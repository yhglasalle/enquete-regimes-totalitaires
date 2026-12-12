/* ================================================================== */
/* Textes partagés de l'enquête                                       */
/* Les modifications du professeur passent par un canal MQTT public,  */
/* en message retenu : tous les appareils reçoivent la même version.  */
/* Aucune donnée d'élève n'y transite.                                */
/* ================================================================== */
window.EnqueteTexts = (() => {
  const BROKERS = [
    "wss://broker.emqx.io:8084/mqtt",
    "wss://broker.hivemq.com:8884/mqtt",
    "wss://test.mosquitto.org:8081/mqtt"
  ];
  const TOPIC = "enquete-regimes/texts/v1";
  const TIMEOUT = 1500;

  let clients = [];
  let connected = false;
  let pending = null;
  let pendingAt = "";
  let settleTimer = null;
  let connectWaiters = [];
  let overrides = {};
  let loaded = false;
  let loadWaiters = [];
  let timer = null;

  /* Textes reçus : clés sûres, valeurs chaînes bornées, rien d'autre. */
  function clean(value) {
    const out = {};
    if (!value || typeof value !== "object" || Array.isArray(value)) return out;
    let n = 0;
    for (const [k, v] of Object.entries(value)) {
      if (n >= 400) break;
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      if (typeof v !== "string" || v.length > 4000) continue;
      out[k.slice(0, 200)] = v;
      n += 1;
    }
    if (typeof value.__sort_extra === "string") out.__sort_extra = value.__sort_extra.slice(0, 65536);
    if (typeof value.__at === "string") out.__at = value.__at.slice(0, 40);
    return out;
  }

  function finish(value) {
    if (loaded) return;
    loaded = true;
    overrides = clean(value);
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const waiters = loadWaiters;
    loadWaiters = [];
    waiters.forEach((cb) => {
      try {
        cb(overrides);
      } catch (_) {}
    });
  }

  function connect(cb) {
    if (typeof mqtt === "undefined") {
      cb?.(false);
      return;
    }
    if (clients.length) {
      if (connected) {
        cb?.(true);
        return;
      }
      const waiter = cb;
      connectWaiters.push(waiter);
      setTimeout(() => {
        const index = connectWaiters.indexOf(waiter);
        if (index >= 0) {
          connectWaiters.splice(index, 1);
          waiter?.(false);
        }
      }, 5000);
      return;
    }

    BROKERS.forEach((url) => {
      const c = mqtt.connect(url, {
        clientId: "enquete-" + Math.random().toString(16).slice(2),
        clean: true,
        connectTimeout: 5000,
        reconnectPeriod: 6000
      });
      c.on("message", (topic, payload) => {
        if (topic !== TOPIC || payload.length > 524288) return;
        try {
          const data = JSON.parse(payload.toString());
          const at = String((data && data.__at) || "");
          if (!pending || at >= pendingAt) { pending = data; pendingAt = at; }
          if (timer) { clearTimeout(timer); timer = null; }
          clearTimeout(settleTimer);
          settleTimer = setTimeout(() => finish(pending), 600);
        } catch (_) {}
      });
      c.on("connect", () => {
        c.subscribe(TOPIC, { qos: 1 });
        if (connected) return;
        connected = true;
        connectWaiters.forEach((waiter) => waiter?.(true));
        connectWaiters = [];
        cb?.(true);
      });
      c.on("close", () => {
        if (clients.every((x) => !x.connected)) connected = false;
      });
      c.on("error", () => {});
      clients.push(c);
    });
  }

  function load(cb) {
    if (loaded) {
      cb?.(overrides);
      return;
    }
    loadWaiters.push(cb);
    if (!timer) timer = setTimeout(() => finish({}), TIMEOUT);
    connect((ok) => {
      if (!ok) finish({});
    });
  }

  function save(next) {
    overrides = clean(next);
    connect((ok) => {
      if (!ok) return;
      const payload = JSON.stringify({ ...overrides, __at: String(Date.now()) });
      clients.forEach((c) => {
        try { if (c.connected) c.publish(TOPIC, payload, { qos: 1, retain: true }); } catch (_) {}
      });
    });
  }

  return { load, save, get: () => overrides };
})();
