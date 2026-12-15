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
  const TIMEOUT = 4000;
  const LS_KEY = "enquete-regimes.texts.local";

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

  function readLocal() {
    try {
      const raw = JSON.parse(localStorage.getItem(LS_KEY) || "null");
      if (raw && raw.texts) return { at: String(raw.at || ""), texts: clean(raw.texts) };
    } catch (_) {}
    return null;
  }
  function writeLocal(at, texts) {
    try { localStorage.setItem(LS_KEY, JSON.stringify({ at, texts })); } catch (_) {}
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
          if (loaded) {
            /* Arrivee tardive : si plus recente que la version affichee,
               on la garde, on la sauvegarde et on previent l'application. */
            const local = readLocal();
            if (!local || at > local.at) {
              overrides = clean(pending);
              writeLocal(at, overrides);
              window.dispatchEvent(new CustomEvent("enquete-texts-updated", { detail: { texts: overrides } }));
            }
            return;
          }
          if (timer) { clearTimeout(timer); timer = null; }
          clearTimeout(settleTimer);
          settleTimer = setTimeout(() => {
            const local = readLocal();
            if (local && local.at > pendingAt) finish(local.texts);
            else { writeLocal(pendingAt, clean(pending)); finish(pending); }
          }, 600);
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
    if (!timer) timer = setTimeout(() => {
      const local = readLocal();
      finish(local ? local.texts : {});
    }, TIMEOUT);
    connect((ok) => {
      if (!ok) {
        const local = readLocal();
        finish(local ? local.texts : {});
      }
    });
  }

  function save(next) {
    overrides = clean(next);
    const at = String(Date.now());
    writeLocal(at, overrides); /* copie sur l'appareil d'abord */
    connect((ok) => {
      if (!ok) return;
      const payload = JSON.stringify({ ...overrides, __at: at });
      clients.forEach((c) => {
        try { if (c.connected) c.publish(TOPIC, payload, { qos: 1, retain: true }); } catch (_) {}
      });
    });
  }

  return { load, save, get: () => overrides };
})();
