const u = require("../lib/uber/core.cjs");

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}
function redirect(res, url) {
  res.statusCode = 303;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Location", url);
  res.end();
}
function cookie(res, value, seconds) {
  res.setHeader("Set-Cookie", "uber_oauth=" + value +
    "; Path=/api/uber/callback; HttpOnly; Secure; SameSite=Lax; Max-Age=" + seconds);
}
function body(req) {
  if (typeof req.body === "string") {
    if (req.body.length > 4096) u.fail(413, "request_too_large");
    try { return JSON.parse(req.body); } catch (_) { u.fail(400, "invalid_request"); }
  }
  return req.body || {};
}
function method(req, expected) {
  if (req.method !== expected) u.fail(405, "method_not_allowed");
}
function startDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) u.fail(400, "invalid_start_date");
  const date = new Date(value + "T00:00:00-03:00");
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value || date.getTime() > Date.now() ||
      date.getTime() < Date.now() - 91 * 86400000) u.fail(400, "invalid_start_date");
  return date.toISOString();
}
function redirectUri() { return u.origin() + "/api/uber/callback"; }
function stateCookie(req) {
  const match = /(?:^|;\s*)uber_oauth=([^;]+)/.exec(req.headers.cookie || "");
  if (!match) u.fail(400, "invalid_oauth_state");
  return u.unseal(match[1], "oauth-state");
}
async function callback(req, res, url) {
  cookie(res, "", 0);
  try {
    if (!u.configured()) u.fail(503, "configuration_required");
    const state = stateCookie(req);
    if (state.exp < Date.now() || !u.equal(state.nonce, url.searchParams.get("state")) ||
        !url.searchParams.get("code")) u.fail(400, "invalid_oauth_state");
    const tokens = await u.tokenExchange({ grant_type: "authorization_code",
      code: url.searchParams.get("code"), redirect_uri: redirectUri() });
    const scopes = tokens.scope.split(/\s+/);
    if (!scopes.includes("partner.trips") || !scopes.includes("partner.payments")) u.fail(403, "missing_scope");
    await u.db("uber_connections", { method: "POST", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ user_id: state.user, driver: state.driver, initial_from: state.from,
        tokens_enc: u.seal(tokens, "tokens:" + state.user) }) });
    return redirect(res, u.origin() + "/?uber=connected");
  } catch (_) { return redirect(res, u.origin() + "/?uber=connection_error"); }
}
async function disconnect(owner) {
  const lease = require("node:crypto").randomUUID();
  const rows = await u.rpc("uber_claim_sync", { p_user_id: owner, p_lease_id: lease });
  if (!rows?.length) u.fail(409, "sync_busy");
  let revoked = false;
  try {
    const tokens = u.unseal(rows[0].tokens_enc, "tokens:" + owner);
    const form = new FormData();
    form.set("client_id", process.env.UBER_CLIENT_ID);
    form.set("client_secret", process.env.UBER_CLIENT_SECRET);
    form.set("token", tokens.access);
    const response = await u.request("https://auth.uber.com/oauth/revoke", { method: "POST",
      body: form });
    revoked = response.ok;
  } catch (_) { /* Local credentials can still be removed. */ }
  await u.db("uber_connections?" + u.query({ user_id: "eq." + owner, lease_id: "eq." + lease }), { method: "DELETE" });
  return { disconnected: true, revoked };
}
async function rescan(owner) {
  const lease = require("node:crypto").randomUUID();
  const rows = await u.rpc("uber_claim_sync", { p_user_id: owner, p_lease_id: lease });
  if (!rows?.length) u.fail(409, "sync_busy");
  try {
    await u.updateLocked(owner, lease, { synced_through: null, sync_cursor: null,
      last_sync_at: null, last_error: null });
  } finally {
    await u.updateLocked(owner, lease, { lease_id: null, lease_until: null }).catch(() => {});
  }
  return u.sync(owner);
}

module.exports = async function handler(req, res) {
  try {
    const url = new URL(req.url, u.origin());
    const action = req.query?.action || url.pathname.split("/").pop();
    if (action === "callback") { method(req, "GET"); return await callback(req, res, url); }
    if (action === "status" && !u.configured()) return send(res, 200, { configured: false });
    if (!u.configured()) u.fail(503, "configuration_required");
    if (req.headers.origin && req.headers.origin !== u.origin()) u.fail(403, "origin_rejected");
    if (action === "cron") {
      method(req, "GET");
      if (!process.env.CRON_SECRET || !u.equal(u.bearer(req), process.env.CRON_SECRET)) u.fail(401, "authentication_required");
      const accounts = await u.db("uber_connections?" + u.query({ select: "user_id",
        order: "last_sync_at.asc.nullsfirst", limit: "10" }));
      const deadline = Date.now() + 22000;
      let processed = 0;
      for (const account of accounts) {
        if (Date.now() >= deadline) break;
        try {
          let result;
          do { result = await u.sync(account.user_id); }
          while (result.status === "pending" && Date.now() < deadline);
        } catch (_) { /* Recorded on the connection. */ }
        processed++;
      }
      return send(res, 200, { processed });
    }
    if (action === "redeem") {
      method(req, "POST");
      const code = body(req).code;
      if (typeof code !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(code)) u.fail(400, "invalid_pair_code");
      const token = u.random(32);
      const ok = await u.rpc("uber_redeem_pair", { p_code_hash: u.hash(code), p_token_hash: u.hash(token) });
      if (!ok) u.fail(400, "invalid_pair_code");
      return send(res, 200, { token });
    }
    if (action === "device-sync" || action === "unpair") {
      method(req, "POST");
      const token = u.bearer(req);
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) u.fail(401, "invalid_device");
      const tokenHash = u.hash(token);
      if (action === "unpair") {
        await u.db("uber_devices?" + u.query({ token_hash: "eq." + tokenHash }), { method: "DELETE" });
        return send(res, 200, { unpaired: true });
      }
      const now = new Date().toISOString();
      const cutoff = new Date(Date.now() - 60000).toISOString();
      const devices = await u.db("uber_devices?" + u.query({ token_hash: "eq." + tokenHash,
        expires_at: "gt." + now, or: "(last_trigger_at.is.null,last_trigger_at.lt." + cutoff + ")" }), {
        method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ last_trigger_at: now })
      });
      if (!devices.length) {
        const existing = await u.db("uber_devices?" + u.query({ token_hash: "eq." + tokenHash,
          expires_at: "gt." + now, select: "user_id" }));
        if (!existing.length) u.fail(401, "invalid_device");
        return send(res, 200, { status: "cooldown" });
      }
      return send(res, 200, await u.sync(devices[0].user_id));
    }
    const owner = await u.user(req);
    if (action === "status") {
      method(req, "GET");
      const c = await u.connection(owner);
      return send(res, 200, { configured: true, connected: !!c, driver: c?.driver || null,
        lastSyncAt: c?.last_sync_at || null, error: c?.last_error || null, pending: !!c?.sync_cursor });
    }
    method(req, "POST");
    if (action === "connect") {
      if (await u.connection(owner)) u.fail(409, "already_connected");
      const data = body(req);
      if (!["martin", "osvaldo"].includes(data.driver)) u.fail(400, "invalid_driver");
      const from = startDate(data.startDate);
      const nonce = u.random(32);
      cookie(res, u.seal({ user: owner, driver: data.driver, from, nonce, exp: Date.now() + 600000 }, "oauth-state"), 600);
      const auth = new URL("https://auth.uber.com/oauth/v2/authorize");
      auth.search = new URLSearchParams({ client_id: process.env.UBER_CLIENT_ID, response_type: "code",
        redirect_uri: redirectUri(), scope: "partner.trips partner.payments", state: nonce }).toString();
      return send(res, 200, { url: auth.toString() });
    }
    if (action === "sync") {
      if (!await u.connection(owner)) u.fail(409, "not_connected");
      return send(res, 200, await u.sync(owner));
    }
    if (action === "rescan") return send(res, 200, await rescan(owner));
    if (action === "pair") {
      if (!await u.connection(owner)) u.fail(409, "not_connected");
      const code = u.random(16);
      await u.write("uber_pair_codes", [{ user_id: owner, code_hash: u.hash(code),
        expires_at: new Date(Date.now() + 600000).toISOString() }], "user_id");
      return send(res, 200, { code, expiresInSeconds: 600 });
    }
    if (action === "disconnect") {
      if (!await u.connection(owner)) return send(res, 200, { disconnected: true });
      return send(res, 200, await disconnect(owner));
    }
    u.fail(404, "not_found");
  } catch (error) {
    return send(res, error instanceof u.Failure ? error.status : 503,
      { error: error instanceof u.Failure ? error.code : "request_failed" });
  }
};
