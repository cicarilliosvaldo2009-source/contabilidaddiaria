const crypto = require("node:crypto");

class Failure extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
const fail = (status, code) => { throw new Failure(status, code); };
const hash = value => crypto.createHash("sha256").update(value).digest("hex");
const random = bytes => crypto.randomBytes(bytes).toString("base64url");
const equal = (a, b) => {
  const x = Buffer.from(String(a || "")), y = Buffer.from(String(b || ""));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const origin = () => process.env.APP_ORIGIN || "https://contabilidaddiaria.vercel.app";
const supabase = () => process.env.SUPABASE_URL || "https://dpsffmkoimzvqgwksoff.supabase.co";
const configured = () => Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY &&
  process.env.UBER_CLIENT_ID && process.env.UBER_CLIENT_SECRET && process.env.UBER_TOKEN_KEY);
const key = () => {
  const k = Buffer.from(process.env.UBER_TOKEN_KEY || "", "base64");
  if (k.length !== 32) fail(503, "configuration_required");
  return k;
};
function seal(value, purpose) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  cipher.setAAD(Buffer.from(purpose));
  const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
}
function unseal(value, purpose) {
  try {
    const data = Buffer.from(value, "base64url");
    const cipher = crypto.createDecipheriv("aes-256-gcm", key(), data.subarray(0, 12));
    cipher.setAAD(Buffer.from(purpose));
    cipher.setAuthTag(data.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString("utf8"));
  } catch (_) { fail(400, "invalid_encrypted_value"); }
}
async function request(url, options = {}) {
  try {
    return await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(8000) });
  } catch (_) { fail(503, "upstream_unavailable"); }
}
async function db(path, options = {}) {
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!secret) fail(503, "configuration_required");
  const headers = { apikey: secret, "Content-Type": "application/json", ...options.headers };
  if (!secret.startsWith("sb_")) headers.Authorization = "Bearer " + secret;
  const response = await request(supabase() + "/rest/v1/" + path, { ...options, headers });
  if (!response.ok) fail(response.status === 409 ? 409 : 503, "database_error");
  const body = await response.text();
  return body ? JSON.parse(body) : null;
}
const query = values => new URLSearchParams(values).toString();
const write = (table, rows, conflict) => db(table + "?" + query({ on_conflict: conflict }), {
  method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
  body: JSON.stringify(rows)
});
const rpc = (name, args) => db("rpc/" + name, { method: "POST", body: JSON.stringify(args) });
const bearer = req => {
  const match = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization || "");
  if (!match) fail(401, "authentication_required");
  return match[1];
};
async function user(req) {
  const token = bearer(req);
  const response = await request(supabase() + "/auth/v1/user", {
    headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY || "", Authorization: "Bearer " + token }
  });
  if (!response.ok) fail(401, "authentication_required");
  const result = await response.json();
  if (!/^[0-9a-f-]{36}$/i.test(result.id || "")) fail(401, "authentication_required");
  return result.id;
}
async function tokenExchange(fields) {
  const values = {
    client_id: process.env.UBER_CLIENT_ID, client_secret: process.env.UBER_CLIENT_SECRET, ...fields
  };
  const body = new FormData();
  for (const [name, value] of Object.entries(values)) body.set(name, value);
  const response = await request("https://auth.uber.com/oauth/v2/token", { method: "POST", body });
  if (!response.ok) fail(response.status === 400 || response.status === 401 ? 409 : 503, "uber_reauthorization_required");
  const data = await response.json();
  const refresh = data.refresh_token || (fields.grant_type === "refresh_token" ? fields.refresh_token : "");
  if (!data.access_token || !refresh || !(Number(data.expires_in) > 0)) fail(503, "invalid_uber_token");
  return { access: data.access_token, refresh, expires: Date.now() + Number(data.expires_in) * 1000,
    scope: data.scope || "" };
}
const connection = id => db("uber_connections?" + query({ user_id: "eq." + id, select: "*" }))
  .then(rows => rows[0] || null);
async function updateLocked(id, lease, values) {
  const rows = await db("uber_connections?" + query({ user_id: "eq." + id, lease_id: "eq." + lease }), {
    method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(values)
  });
  if (!rows || rows.length !== 1) fail(409, "sync_lock_lost");
}
const validId = id => typeof id === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(id);
const currency = value => typeof value === "string" && /^[A-Z]{3}$/.test(value);
const number = value => typeof value === "number" && Number.isFinite(value) && Math.abs(value) < 1e12;
const timestamp = value => Number.isFinite(value) && value > 0 && value < 4102444800;
const iso = seconds => new Date(seconds * 1000).toISOString();

function tripRow(t, owner, driver) {
  if (t.status !== "completed" || !validId(t.trip_id) || !currency(t.currency_code)) return null;
  const completed = t.dropoff?.timestamp || t.drop_off?.timestamp ||
    (t.status_changes || []).find(s => s.status === "completed")?.timestamp;
  if (!timestamp(completed)) return null;
  return { user_id: owner, trip_id: t.trip_id, driver, completed_at: iso(completed),
    fare_amount: number(t.fare) ? t.fare : null, currency: t.currency_code,
    duration_seconds: Number.isSafeInteger(t.duration) && t.duration >= 0 ? t.duration : null };
}
function paymentRow(p, owner) {
  if (!validId(p.payment_id) || !currency(p.currency_code) || !number(p.amount) || !timestamp(p.event_time)) return null;
  return { user_id: owner, payment_id: p.payment_id, trip_id: validId(p.trip_id) ? p.trip_id : null,
    category: typeof p.category === "string" ? p.category.slice(0, 80) : "unknown",
    amount: p.amount, currency: p.currency_code, event_at: iso(p.event_time),
    cash_collected: number(p.cash_collected) ? p.cash_collected : null };
}

async function sync(owner) {
  const lease = crypto.randomUUID();
  const claimed = await rpc("uber_claim_sync", { p_user_id: owner, p_lease_id: lease });
  if (!claimed?.length) return { status: "busy" };
  const account = claimed[0];
  const deadline = Date.now() + 18000;
  let tokens;
  try {
    if (!account.sync_cursor && account.last_sync_at && account.synced_through &&
        Date.now() - new Date(account.last_sync_at).getTime() < 60000 &&
        Date.now() - new Date(account.synced_through).getTime() < 10 * 60 * 1000) {
      return { status: "cooldown" };
    }
    tokens = unseal(account.tokens_enc, "tokens:" + owner);
    async function refresh() {
      tokens = await tokenExchange({ grant_type: "refresh_token", refresh_token: tokens.refresh });
      await updateLocked(owner, lease, { tokens_enc: seal(tokens, "tokens:" + owner) });
    }
    async function uber(url) {
      if (tokens.expires < Date.now() + 60000) await refresh();
      let response = await request(url, { headers: { Authorization: "Bearer " + tokens.access } });
      if (response.status === 401) {
        await refresh();
        response = await request(url, { headers: { Authorization: "Bearer " + tokens.access } });
      }
      if (response.status === 401 || response.status === 409) fail(409, "uber_reauthorization_required");
      if (!response.ok) fail(503, response.status === 429 ? "uber_rate_limited" : "uber_unavailable");
      return response.json();
    }
    let cursor = account.sync_cursor;
    if (!cursor) {
      const initial = Math.floor(new Date(account.initial_from).getTime() / 1000);
      const through = account.synced_through ? Math.floor(new Date(account.synced_through).getTime() / 1000) : null;
      const from = through === null ? initial : Math.max(initial, through - 48 * 3600);
      const to = Math.min(Math.floor(Date.now() / 1000), from + 7 * 86400);
      if (to <= from) return { status: "pending" };
      cursor = { phase: "trips", from, to, offset: 0 };
      await updateLocked(owner, lease, { sync_cursor: cursor });
    }
    let pages = 0;
    while (Date.now() < deadline && pages < 4) {
      if (cursor.phase === "recalculate") {
        await rpc("uber_recalculate", { p_user_id: owner });
        const previous = account.synced_through ? new Date(account.synced_through).getTime() : 0;
        const through = Math.max(previous, cursor.to * 1000);
        await updateLocked(owner, lease, { sync_cursor: null, synced_through: new Date(through).toISOString(),
          last_sync_at: new Date().toISOString(), last_error: null });
        return { status: through < Date.now() - 10 * 60 * 1000 ? "pending" : "synced" };
      }
      if (!["trips", "payments"].includes(cursor.phase) || !Number.isSafeInteger(cursor.offset)) fail(503, "invalid_cursor");
      const params = query({ from_time: String(cursor.from), to_time: String(cursor.to), limit: "50", offset: String(cursor.offset) });
      const page = await uber("https://api.uber.com/v1/partners/" + cursor.phase + "?" + params);
      const items = page[cursor.phase];
      if (!Array.isArray(items)) fail(503, "invalid_uber_response");
      if (cursor.phase === "trips") {
        const rows = items.map(t => tripRow(t, owner, account.driver)).filter(Boolean);
        if (rows.length) await write("uber_trips", rows, "user_id,trip_id");
        const canceled = items.filter(t => ["driver_canceled", "rider_canceled"].includes(t.status) && validId(t.trip_id));
        if (canceled.length) await db("uber_trips?" + query({ user_id: "eq." + owner,
          trip_id: "in.(" + canceled.map(t => t.trip_id).join(",") + ")" }), { method: "DELETE" });
      } else {
        const rows = items.map(p => paymentRow(p, owner)).filter(Boolean);
        if (rows.length) await write("uber_payments", rows, "user_id,payment_id");
      }
      const next = cursor.offset + items.length;
      const more = items.length === 50 && (!Number.isFinite(page.count) || next < page.count);
      cursor = more ? { ...cursor, offset: next } :
        { ...cursor, phase: cursor.phase === "trips" ? "payments" : "recalculate", offset: 0 };
      await updateLocked(owner, lease, { sync_cursor: cursor });
      pages++;
    }
    return { status: "pending" };
  } catch (error) {
    const code = error instanceof Failure ? error.code : "sync_failed";
    await updateLocked(owner, lease, { last_error: code }).catch(() => {});
    throw error;
  } finally {
    await updateLocked(owner, lease, { lease_id: null, lease_until: null }).catch(() => {});
  }
}
module.exports = { Failure, fail, hash, random, equal, origin, configured, seal, unseal, request, db, query,
  write, rpc, bearer, user, tokenExchange, connection, updateLocked, sync };
