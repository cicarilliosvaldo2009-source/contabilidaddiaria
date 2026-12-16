(() => {
  "use strict";
  const el = id => document.getElementById(id);
  const status = el("uber-connection-status"), message = el("uber-action-status");
  const form = el("uber-connect-form"), actions = el("uber-connected-actions");
  const pairDisplay = el("uber-pair-display"), pairCode = el("uber-pair-code");
  let owner = null, connected = false, working = false, initialized = false;
  const today = () => {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires",
      year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
    const get = type => parts.find(p => p.type === type).value;
    return get("year") + "-" + get("month") + "-" + get("day");
  };
  const explain = code => ({
    configuration_required: "Falta configurar la integración en Vercel.",
    authentication_required: "Iniciá sesión nuevamente.",
    uber_reauthorization_required: "Uber requiere volver a autorizar la conexión.",
    invalid_start_date: "Elegí una fecha válida de los últimos 90 días.",
    already_connected: "Esta cuenta ya está conectada.",
    sync_busy: "Hay una sincronización en curso. Reintentá en unos minutos.",
    not_connected: "Conectá primero tu cuenta de Uber."
  }[code] || "No se pudo completar la operación. Revisá la conexión y reintentá.");
  async function api(action, method = "GET", data) {
    if (!supabaseClient) throw new Error("authentication_required");
    const { data: sessionData } = await supabaseClient.auth.getSession();
    const token = sessionData?.session?.access_token;
    if (!token) throw new Error("authentication_required");
    const response = await fetch("/api/uber/" + action, { method, credentials: "same-origin",
      headers: { Authorization: "Bearer " + token, ...(data ? { "Content-Type": "application/json" } : {}) },
      ...(data ? { body: JSON.stringify(data) } : {}) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || "request_failed");
    return result;
  }
  function clearPair() {
    pairCode.value = "";
    pairDisplay.classList.add("hidden");
  }
  async function refreshStatus() {
    if (typeof supabaseClient === "undefined" || !supabaseClient || !currentUserId) {
      owner = null; connected = false; initialized = false;
      form.classList.add("hidden"); actions.classList.add("hidden"); clearPair();
      status.textContent = "Iniciá sesión para conectar Uber.";
      return;
    }
    const current = currentUserId;
    try {
      const result = await api("status");
      if (current !== currentUserId) return;
      owner = current; initialized = true; connected = !!result.connected;
      form.classList.toggle("hidden", !result.configured || connected);
      actions.classList.toggle("hidden", !result.configured || !connected);
      if (!result.configured) { status.textContent = "La conexión con Uber aún requiere configuración del servidor."; return; }
      if (!el("uber-start-date").value) el("uber-start-date").value = today();
      el("uber-start-date").max = today();
      const min = new Date(); min.setDate(min.getDate() - 90);
      el("uber-start-date").min = min.toISOString().slice(0, 10);
      if (!connected) {
        const driver = resolveDriverFromEmail(currentUserEmail);
        if (driver) el("uber-driver").value = driver;
        status.textContent = "Uber no está conectado.";
        clearPair();
      } else {
        const last = result.lastSyncAt ? new Date(result.lastSyncAt).toLocaleString("es-AR",
          { timeZone: "America/Argentina/Buenos_Aires" }) : "pendiente";
        status.textContent = "Conectado · " + getDriverLabel(result.driver) + " · Última sincronización " + last +
          (result.error ? " · Revisá la conexión con Uber." : result.pending ? " · Importación en curso." : "");
      }
    } catch (error) {
      if (current === currentUserId) status.textContent = explain(error.message);
    }
  }
  async function sync() {
    if (working || !connected || owner !== currentUserId) return;
    working = true;
    try {
      let result;
      for (let i = 0; i < 30; i++) {
        result = await api("sync", "POST", {});
        if (result.status !== "pending") break;
        await new Promise(resolve => setTimeout(resolve, 1500));
        if (document.hidden || owner !== currentUserId) break;
      }
      message.textContent = result?.status === "pending" ? "Importación pendiente. Continuará automáticamente." :
        result?.status === "busy" ? "Sincronización en curso." : "Sincronización actualizada.";
      await refreshStatus();
      if (typeof loadUberTripLedger === "function") await loadUberTripLedger();
    } catch (error) { message.textContent = explain(error.message); }
    finally { working = false; }
  }
  el("uber-connect").addEventListener("click", async () => {
    message.textContent = "Abriendo autorización de Uber…";
    try {
      const result = await api("connect", "POST", { driver: el("uber-driver").value,
        startDate: el("uber-start-date").value });
      const target = new URL(result.url);
      if (target.origin !== "https://auth.uber.com") throw new Error("invalid_redirect");
      location.assign(target.href);
    } catch (error) { message.textContent = explain(error.message); }
  });
  el("uber-sync-now").addEventListener("click", sync);
  el("uber-rescan").addEventListener("click", async () => {
    if (working || !connected || !confirm("¿Revisar todos los viajes desde la fecha inicial? Se conservarán los registros existentes.")) return;
    working = true;
    try {
      await api("rescan", "POST", {});
      message.textContent = "Revisión iniciada.";
    } catch (error) { message.textContent = explain(error.message); return; }
    finally { working = false; }
    await sync();
  });
  el("uber-pair").addEventListener("click", async () => {
    try {
      const result = await api("pair", "POST", {});
      pairCode.value = result.code; pairDisplay.classList.remove("hidden"); pairCode.select();
      message.textContent = "El código anterior dejó de ser válido.";
    } catch (error) { message.textContent = explain(error.message); }
  });
  el("uber-copy-code").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(pairCode.value); message.textContent = "Código copiado."; }
    catch (_) { pairCode.select(); message.textContent = "Seleccioná y copiá el código."; }
  });
  el("uber-disconnect").addEventListener("click", async () => {
    if (!confirm("¿Desconectar Uber? Los viajes importados se conservan y los teléfonos dejarán de sincronizar.")) return;
    try {
      const result = await api("disconnect", "POST", {});
      clearPair();
      message.textContent = result.revoked === false
        ? "Desconectado aquí. Revisá también las aplicaciones autorizadas en Uber." : "Uber desconectado.";
      await refreshStatus();
    } catch (error) { message.textContent = explain(error.message); }
  });
  const returned = new URL(location.href);
  const oauth = returned.searchParams.get("uber");
  if (oauth) {
    returned.searchParams.delete("uber"); history.replaceState(null, "", returned.pathname + returned.search + returned.hash);
    message.textContent = oauth === "connected" ? "Uber conectado." : "No se pudo autorizar Uber. Revisá los permisos solicitados.";
    if (typeof setView === "function") setView("history");
  }
  async function tick() {
    if (document.hidden) return;
    const changed = typeof currentUserId !== "undefined" && owner !== currentUserId;
    if (!initialized || changed) {
      await refreshStatus();
      if (connected) void sync();
    }
  }
  void tick();
  setInterval(() => { if (!initialized || owner !== currentUserId) void tick(); }, 10000);
  setInterval(() => { if (!document.hidden && connected) void sync(); }, 120000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) { void tick(); if (connected) void sync(); } });
})();
