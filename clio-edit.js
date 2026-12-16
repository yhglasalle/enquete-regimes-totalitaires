/* ==================================================================
   Clio - édition des textes d'une activité interactive (v2, unifié)
   Même système pour toutes les activités : ?clioedit=1 (ou ?edit=1),
   code professeur, clic sur un texte, Enregistrer.

   Fiabilité :
   - chaque modification est d'abord gardée sur l'appareil ;
   - l'envoi part sur 3 serveurs de classe en parallèle, en message
     retenu, avec accusé de réception ; hors ligne, il repart tout
     seul dès que la connexion revient (file d'attente persistante) ;
   - les textes modifiés sont réappliqués en permanence : après avoir
     quitté le mode édition, à chaque changement d'écran, et même si
     le serveur répond en retard ;
   - un texte est retrouvé par son contenu d'origine (empreinte),
     jamais par sa position dans l'écran ;
   - en cas de versions concurrentes, la plus récente gagne ; des
     modifications locales non encore envoyées ne sont jamais perdues
     (fusion, le local gagne à égalité).

   Sécurité (site statique, canal public : durci au maximum) :
   - code professeur vérifié par empreinte SHA-256, jamais en clair ;
   - blocage progressif après essais ratés (2 libres, puis 5 s à 5 min) ;
   - session d'édition expirante (4 h), aucun code dans l'adresse ;
   - tout ce qui arrive du serveur est validé strictement (format des
     clés, nombre et taille bornés) et inséré en texte brut uniquement :
     aucun HTML, aucun script ne peut passer par un texte modifié.
   Limite connue : le canal étant public, quelqu'un qui lit le code
   source pourrait théoriquement y publier. La validation borne les
   dégâts à du texte brut borné ; une vraie authentification d'écriture
   demanderait un serveur avec comptes.
   ================================================================== */
(function () {
  'use strict';

  const script = document.currentScript;
  const rawProject = (script && script.dataset.project)
    || document.documentElement.dataset.clioProject
    || 'activite';
  const PROJECT = /^[A-Za-z0-9_-]{1,64}$/.test(rawProject) ? rawProject : 'activite';
  const BROKERS = [
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt',
    'wss://test.mosquitto.org:8081/mqtt'
  ];
  const TOPIC = 'clio/edit/v1/' + PROJECT;
  const ROOT = 'kleo/live/7d3f9a1c';
  const LS_KEY = 'clio.edit.' + PROJECT;
  const META_KEY = 'clio.edit.meta.' + PROJECT;
  const UNLOCK_KEY = 'clio.edit.unlocked.' + PROJECT;
  /* Empreinte SHA-256 du code professeur (via clio-auth.js si chargé). */
  const CODE_SHA256 = 'b96fab1c10a9c5c79dea6046fcdb512962e9bcea3a47c67be84c1c9a273d3b4a';
  const LOCK_KEY = 'clio_edit_lock';
  const UNLOCK_MINUTES = 240;
  const MAX_TEXTS = 400;
  const MAX_VALUE = 2000;
  const MAX_PAYLOAD = 262144;

  const undoStack = [];
  function pushUndo() {
    undoStack.push(JSON.stringify(state.overrides));
    if (undoStack.length > 40) undoStack.shift();
  }
  function undoLast() {
    const last = undoStack.pop();
    if (!last) { setStatus('Rien à annuler'); return; }
    try { state.overrides = cleanOverrides(JSON.parse(last)); } catch (e) { return; }
    touch();
    apply();
    updateCount();
    schedulePublish();
    setStatus('Dernière modification annulée');
  }

  const state = {
    overrides: {},
    updatedAt: 0,      /* horodatage de la version locale */
    pending: false,    /* modifications pas encore confirmées par un serveur */
    unlocked: false,
    editMode: false,
    applying: false,
    clients: [],
    publishTimer: 0,
    applyTimer: 0,
    retryTimer: 0,
    hint: null,
    popover: null,
    bar: null,
    startButton: null,
    status: 'Hors ligne',
    editing: null
  };

  /* ---------------- utilitaires ---------------- */
  const norm = (t) => String(t == null ? '' : t).replace(/\s+/g, ' ').trim();
  function hash(t) {
    let h = 0x811c9dc5;
    for (let i = 0; i < t.length; i += 1) { h ^= t.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return (h >>> 0).toString(16);
  }
  /* Textes reçus ou relus : clés au format attendu, valeurs bornées.
     Les anciennes clés « empreinte-index » sont migrées en « empreinte ». */
  function cleanOverrides(v) {
    const out = {};
    if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
    let n = 0;
    for (const [k, val] of Object.entries(v)) {
      if (n >= MAX_TEXTS) break;
      const m = /^([0-9a-f]{1,8})(?:-\d{1,4})?$/.exec(k);
      if (!m || typeof val !== 'string' || !val.trim()) continue;
      if (!(m[1] in out)) n += 1;
      out[m[1]] = val.slice(0, MAX_VALUE);
    }
    return out;
  }
  /* Un message du serveur : format v2 {v,at,texts} ou ancien format
     (objet de textes seul, sans horodatage : traité comme le plus ancien). */
  function parsePayload(text) {
    let data;
    try { data = JSON.parse(text); } catch (e) { return null; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    if (data.v === 2 && data.texts && typeof data.texts === 'object') {
      let at = Number(data.at) || 0;
      if (at > Date.now() + 5 * 60000) at = Date.now(); /* horloge fausse : borner */
      return { at, texts: cleanOverrides(data.texts) };
    }
    return { at: 0, texts: cleanOverrides(data) };
  }
  function readLocal() {
    let texts = {};
    let at = 0;
    let pending = false;
    try {
      const raw = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
      if (raw && raw.v === 2) { texts = cleanOverrides(raw.texts); at = Number(raw.at) || 0; }
      else if (raw) texts = cleanOverrides(raw); /* ancien format */
    } catch (e) {}
    try {
      const meta = JSON.parse(localStorage.getItem(META_KEY) || 'null');
      if (meta) { pending = !!meta.pending; if (!at) at = Number(meta.at) || 0; }
    } catch (e) {}
    return { texts, at, pending };
  }
  function writeLocal() {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({ v: 2, at: state.updatedAt, texts: state.overrides }));
      localStorage.setItem(META_KEY, JSON.stringify({ at: state.updatedAt, pending: state.pending }));
    } catch (e) {}
  }
  /* Nouvelle version locale : horodatage, copie sur l'appareil, envoi à faire. */
  function touch() {
    state.updatedAt = Math.max(Date.now(), state.updatedAt + 1);
    state.pending = true;
    writeLocal();
  }
  function unlockValid() {
    /* Code deja donne a l'entree de Clio (session professeur) : on ne le
       redemande pas ici non plus. */
    if (window.ClioAuth) return ClioAuth.proofValid(UNLOCK_KEY, CODE_SHA256) || ClioAuth.teacherAuthed();
    try {
      return [UNLOCK_KEY, 'kleo_teacher'].some((key) => {
        const raw = JSON.parse(sessionStorage.getItem(key) || 'null');
        return !!(raw && raw.v === 2 && raw.h === CODE_SHA256 && raw.exp > Date.now());
      });
    } catch (e) { return false; }
  }
  function setUnlocked() {
    state.unlocked = true;
    if (window.ClioAuth) ClioAuth.grantProof(UNLOCK_KEY, CODE_SHA256, UNLOCK_MINUTES / 60);
    else {
      try { sessionStorage.setItem(UNLOCK_KEY, JSON.stringify({ v: 2, h: CODE_SHA256, exp: Date.now() + UNLOCK_MINUTES * 60000 })); } catch (e) {}
    }
    enterEditMode();
  }
  async function checkCode(code) {
    if (window.ClioAuth) return ClioAuth.checkCode(code, CODE_SHA256);
    if (!window.crypto || !crypto.subtle) return false;
    try {
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(code).trim()));
      return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('') === CODE_SHA256;
    } catch (e) { return false; }
  }
  /* Blocage progressif, même sans clio-auth.js : 2 essais libres,
     puis 5 s, 15 s, 30 s, 60 s, 120 s, 300 s. */
  const LOCK_DELAYS = [0, 0, 5000, 15000, 30000, 60000, 120000, 300000];
  function lockRead() {
    try { return JSON.parse(localStorage.getItem(LOCK_KEY) || 'null') || { fails: 0, until: 0 }; }
    catch (e) { return { fails: 0, until: 0 }; }
  }
  function lockRemaining() {
    if (window.ClioAuth) return ClioAuth.lockRemaining(LOCK_KEY);
    return Math.max(0, lockRead().until - Date.now());
  }
  function lockMessage(ms) {
    if (window.ClioAuth) return ClioAuth.lockMessage(ms);
    const s = Math.ceil(ms / 1000);
    return 'Réessaie dans ' + (s >= 60 ? Math.ceil(s / 60) + ' min' : s + ' s') + '.';
  }
  function lockFail() {
    if (window.ClioAuth) return ClioAuth.lockFail(LOCK_KEY);
    const cur = lockRead();
    const fails = (cur.fails || 0) + 1;
    const delay = LOCK_DELAYS[Math.min(fails, LOCK_DELAYS.length - 1)];
    try { localStorage.setItem(LOCK_KEY, JSON.stringify({ fails, until: Date.now() + delay })); } catch (e) {}
    return delay;
  }
  function lockReset() {
    if (window.ClioAuth) { ClioAuth.lockReset(LOCK_KEY); return; }
    try { localStorage.removeItem(LOCK_KEY); } catch (e) {}
  }
  function count() { return Object.keys(state.overrides).length; }

  /* ---------------- application des textes ---------------- */
  function isSkipped(el) {
    return !!(el && el.closest && el.closest('script,style,noscript,template,textarea,option,select,input,[data-clio-edit-ui]'));
  }
  function apply() {
    if (state.applying || !document.body) return;
    if (!state.editMode && !count()) return; /* rien à appliquer, rien à marquer */
    state.applying = true;
    try {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        if (!node.nodeValue || !node.nodeValue.trim()) continue;
        const el = node.parentElement;
        if (!el || isSkipped(el)) continue;
        const orig = node.__clioOrig != null ? node.__clioOrig : node.nodeValue;
        if (!orig || !orig.trim()) continue;
        const key = hash(norm(orig));
        node.__clioKey = key;
        node.__clioOrig = orig;
        if (state.editMode) el.setAttribute('data-ce-text', '');
        const val = state.overrides[key];
        if (typeof val === 'string' && val.length) {
          const lead = (orig.match(/^\s*/) || [''])[0];
          const trail = (orig.match(/\s*$/) || [''])[0];
          const next = lead + val + trail;
          if (node.nodeValue !== next) node.nodeValue = next;
          node.__clioApplied = true;
        } else if (node.__clioApplied) {
          if (node.nodeValue !== orig) node.nodeValue = orig;
          node.__clioApplied = false;
        }
      }
    } finally {
      state.applying = false;
    }
    if (state.popover) updateCount();
  }
  function scheduleApply() {
    clearTimeout(state.applyTimer);
    state.applyTimer = setTimeout(apply, 80);
  }

  /* ---------------- serveurs de classe ---------------- */
  function connectedClients() {
    return state.clients.filter((c) => c && c.connected);
  }
  function connect() {
    if (typeof mqtt === 'undefined' || state.clients.length) return;
    BROKERS.forEach((url) => {
      let client;
      try {
        client = mqtt.connect(url, {
          clientId: 'clio-edit-' + Math.random().toString(16).slice(2),
          clean: true,
          connectTimeout: 6000,
          reconnectPeriod: 6000
        });
      } catch (e) { return; }
      state.clients.push(client);
      client.on('connect', () => {
        client.subscribe(TOPIC, { qos: 1 });
        refreshStatus();
        /* Laisser le message retenu arriver et se fusionner avant d'envoyer. */
        if (state.pending) setTimeout(publish, 900);
      });
      client.on('close', refreshStatus);
      client.on('error', () => {});
      client.on('message', (topic, payload) => {
        if (topic !== TOPIC || payload.length > MAX_PAYLOAD) return;
        const remote = parsePayload(payload.toString());
        if (remote) mergeRemote(remote);
      });
    });
  }
  function mergeRemote(remote) {
    if (remote.at === state.updatedAt
      && JSON.stringify(remote.texts) === JSON.stringify(state.overrides)) return;
    if (state.pending && state.updatedAt >= remote.at) {
      /* Modifications locales non envoyées : jamais perdues. Si le serveur
         a d'autres textes, on fusionne (le local gagne) et on renvoie. */
      const merged = { ...remote.texts, ...state.overrides };
      if (JSON.stringify(merged) !== JSON.stringify(state.overrides)) {
        state.overrides = merged;
        touch();
        apply();
        updateCount();
      }
      schedulePublish();
      return;
    }
    if (remote.at > state.updatedAt || (!state.updatedAt && !count())) {
      state.overrides = remote.texts;
      state.updatedAt = remote.at;
      state.pending = false;
      writeLocal();
      apply();
      updateCount();
      refreshStatus();
    }
  }
  function schedulePublish() {
    clearTimeout(state.publishTimer);
    state.publishTimer = setTimeout(publish, 500);
  }
  function publish() {
    const clients = connectedClients();
    if (!clients.length) { refreshStatus(); armRetry(); return; }
    const payload = JSON.stringify({ v: 2, at: state.updatedAt, texts: state.overrides });
    let acked = false;
    clients.forEach((client) => {
      try {
        client.publish(TOPIC, payload, { qos: 1, retain: true }, (err) => {
          if (err || acked) return;
          acked = true;
          if (state.pending) {
            state.pending = false;
            writeLocal();
          }
          refreshStatus();
        });
      } catch (e) {}
    });
    /* Aucun accusé sous 8 s : on réessaiera, la copie locale est là. */
    setTimeout(() => { if (state.pending) { refreshStatus(); armRetry(); } }, 8000);
  }
  function armRetry() {
    clearTimeout(state.retryTimer);
    state.retryTimer = setTimeout(() => { if (state.pending) publish(); }, 15000);
  }
  function refreshStatus() {
    if (state.pending) {
      setStatus(connectedClients().length
        ? 'Envoi en cours…'
        : 'Enregistré sur cet appareil, envoi dès que la connexion revient');
    } else if (connectedClients().length) {
      setStatus(count() ? 'Publié pour les élèves' : 'Connecté');
    } else {
      setStatus('Hors ligne');
    }
  }

  /* ---------------- interface ---------------- */
  function injectStyle() {
    if (document.getElementById('clio-edit-style')) return;
    const style = document.createElement('style');
    style.id = 'clio-edit-style';
    style.textContent = `
      [data-clio-edit-ui] { box-sizing: border-box; font-family: Inter, system-ui, -apple-system, "Segoe UI", sans-serif; }
      body.ce-edit [data-ce-text] { cursor: text; }
      body.ce-edit [data-ce-text]:hover { outline: 1.5px dashed rgba(184,84,47,.75); outline-offset: 3px; border-radius: 4px; }
      .ce-start { position: fixed; right: 18px; bottom: 18px; z-index: 2147483646; width: 52px; height: 52px; border-radius: 50%; border: 0; background: #152420; color: #F7F2E7; box-shadow: 0 12px 30px -12px rgba(0,0,0,.6); cursor: pointer; display: grid; place-items: center; }
      .ce-start svg { width: 24px; height: 24px; }
      .ce-bar { position: fixed; left: 50%; bottom: 16px; transform: translateX(-50%); z-index: 2147483647; display: flex; flex-direction: column; align-items: stretch; gap: 8px; max-width: calc(100vw - 24px); padding: 10px 14px; border-radius: 14px; background: rgba(21,36,32,.96); color: #F7F2E7; box-shadow: 0 18px 40px -18px rgba(0,0,0,.7); font-size: 13px; }
      .ce-bar-info { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
      .ce-bar-actions { display: flex; align-items: center; gap: 8px; flex-wrap: nowrap; overflow-x: auto; padding-bottom: 2px; }
      .ce-bar-actions button { white-space: nowrap; flex: 0 0 auto; }
      .ce-bar strong { letter-spacing: .02em; }
      .ce-bar .ce-count { opacity: .8; }
      .ce-bar .ce-status { opacity: .6; font-size: 11px; }
      .ce-bar button { border: 1px solid rgba(247,242,231,.3); background: transparent; color: #F7F2E7; border-radius: 999px; padding: 6px 12px; font: inherit; font-size: 12px; cursor: pointer; }
      .ce-bar button:hover { background: rgba(247,242,231,.12); }
      .ce-bar button.ce-primary { background: #F7F2E7; color: #152420; border-color: #F7F2E7; font-weight: 600; }
      .ce-hint { position: fixed; z-index: 2147483645; pointer-events: none; width: 22px; height: 22px; border-radius: 7px; background: #b8542f; color: #fff; display: grid; place-items: center; box-shadow: 0 4px 10px rgba(0,0,0,.25); }
      .ce-hint svg { width: 13px; height: 13px; }
      .ce-pop { position: fixed; z-index: 2147483647; width: min(420px, calc(100vw - 20px)); background: #FFFDF7; color: #152420; border-radius: 14px; padding: 14px; box-shadow: 0 24px 60px -20px rgba(0,0,0,.55); border: 1px solid rgba(21,36,32,.15); }
      .ce-pop label { display: block; font-size: 10px; letter-spacing: .12em; text-transform: uppercase; color: #6b6a60; margin-bottom: 6px; }
      .ce-pop textarea { width: 100%; min-height: 74px; resize: vertical; border: 1px solid rgba(21,36,32,.2); border-radius: 10px; padding: 9px 10px; font: inherit; font-size: 14px; line-height: 1.45; color: #152420; background: #fff; }
      .ce-pop .ce-pop-actions { display: flex; gap: 8px; justify-content: flex-end; flex-wrap: wrap; margin-top: 10px; }
      .ce-pop button { border-radius: 999px; padding: 7px 14px; font: inherit; font-size: 12px; cursor: pointer; border: 1px solid rgba(21,36,32,.2); background: transparent; color: #152420; }
      .ce-pop button:hover { background: rgba(21,36,32,.06); }
      .ce-pop button.ce-primary { background: #152420; color: #F7F2E7; border-color: #152420; font-weight: 600; }
      .ce-pop button.ce-danger { color: #a2321b; border-color: rgba(162,50,27,.4); }
      @media (max-width: 640px) { .ce-bar { font-size: 12px; gap: 6px; padding: 8px 10px; } .ce-bar button { padding: 5px 9px; } }
    `;
    document.head.appendChild(style);
  }

  const ICON = {
    pen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg>'
  };

  function setStatus(text) {
    state.status = text;
    const el = state.bar && state.bar.querySelector('.ce-status');
    if (el) el.textContent = text;
  }
  function updateCount() {
    const el = state.bar && state.bar.querySelector('.ce-count');
    if (el) el.textContent = count() + ' texte' + (count() > 1 ? 's' : '') + ' modifié' + (count() > 1 ? 's' : '');
  }

  async function requestUnlock() {
    if (unlockValid()) { setUnlocked(); return; }
    const remaining = lockRemaining();
    if (remaining > 0) { window.alert(lockMessage(remaining)); return; }
    const code = window.prompt('Code professeur');
    if (code == null) return;
    if (await checkCode(code)) {
      /* Une seule saisie pour tout : session professeur + code garde
         pour la surveillance, sans le redemander ailleurs. */
      try {
        sessionStorage.setItem('kleo_teacher', JSON.stringify({ v: 2, h: CODE_SHA256, exp: Date.now() + 6 * 3600000 }));
        sessionStorage.setItem('clio.suivi.code', JSON.stringify({ c: String(code).trim(), exp: Date.now() + 6 * 3600000 }));
      } catch (e) {}
      lockReset();
      setUnlocked();
    } else {
      const delay = lockFail();
      window.alert('Code incorrect.' + (delay ? ' ' + lockMessage(delay) : ''));
    }
  }

  function showStartButton() {
    if (state.startButton) { state.startButton.hidden = false; return; }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ce-start';
    btn.title = 'Mode édition des textes';
    btn.setAttribute('data-clio-edit-ui', '');
    btn.innerHTML = ICON.pen;
    btn.addEventListener('click', requestUnlock);
    document.body.appendChild(btn);
    state.startButton = btn;
  }

  function enterEditMode() {
    state.editMode = true;
    document.body.classList.add('ce-edit');
    if (state.startButton) state.startButton.hidden = true;
    if (!state.bar) {
      const bar = document.createElement('div');
      bar.className = 'ce-bar';
      bar.setAttribute('data-clio-edit-ui', '');
      bar.innerHTML = '<div class="ce-bar-info">'
        + '<strong>Mode édition</strong>'
        + '<span class="ce-count">0 texte modifié</span>'
        + '<span class="ce-status"></span>'
        + '</div>'
        + '<div class="ce-bar-actions">'
        + '<button type="button" class="ce-primary" data-ce-publish>Publier pour les élèves</button>'
        + '<button type="button" data-ce-undo>Annuler</button>'
        + '<button type="button" data-ce-reset>Tout rétablir</button>'
        + '<button type="button" data-ce-quit>Quitter</button>'
        + '</div>';
      document.body.appendChild(bar);
      state.bar = bar;
      bar.addEventListener('click', (e) => {
        if (e.target.closest('[data-ce-publish]')) { touch(); publish(); return; }
        if (e.target.closest('[data-ce-undo]')) { undoLast(); return; }
        if (e.target.closest('[data-ce-reset]')) {
          if (!window.confirm('Rétablir tous les textes d’origine de cette activité ?')) return;
          pushUndo();
          state.overrides = {};
          touch();
          apply();
          updateCount();
          publish();
          return;
        }
        if (e.target.closest('[data-ce-quit]')) {
          state.editMode = false;
          document.body.classList.remove('ce-edit');
          bar.remove();
          state.bar = null;
          closePopover();
          hideHint();
          if (state.startButton) state.startButton.hidden = false;
          apply(); /* les textes modifiés restent affichés hors édition */
        }
      });
    }
    apply();
    updateCount();
    refreshStatus();
    connect();
  }

  function nearestText(el) {
    if (!el) return null;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (node.__clioKey && node.nodeValue && node.nodeValue.trim()) return node;
    }
    return null;
  }

  function showHint(el) {
    if (!state.hint) {
      const hint = document.createElement('span');
      hint.className = 'ce-hint';
      hint.setAttribute('data-clio-edit-ui', '');
      hint.innerHTML = ICON.pen;
      document.body.appendChild(hint);
      state.hint = hint;
    }
    const rect = el.getBoundingClientRect();
    state.hint.style.left = Math.max(4, rect.left - 26) + 'px';
    state.hint.style.top = Math.max(4, rect.top - 2) + 'px';
    state.hint.hidden = false;
  }
  function hideHint() { if (state.hint) state.hint.hidden = true; }

  function closePopover() {
    if (state.popover) { state.popover.remove(); state.popover = null; }
    state.editing = null;
  }

  function openPopover(node) {
    closePopover();
    state.editing = node;
    const key = node.__clioKey;
    const current = state.overrides[key] != null ? state.overrides[key] : norm(node.nodeValue);
    const pop = document.createElement('div');
    pop.className = 'ce-pop';
    pop.setAttribute('data-clio-edit-ui', '');
    pop.innerHTML = '<label>Modifier ce texte</label>'
      + '<textarea maxlength="' + MAX_VALUE + '"></textarea>'
      + '<div class="ce-pop-actions">'
      + (state.overrides[key] != null ? '<button type="button" class="ce-danger" data-ce-revert>Rétablir ce texte</button>' : '')
      + '<button type="button" data-ce-cancel>Annuler</button>'
      + '<button type="button" class="ce-primary" data-ce-save>Enregistrer</button>'
      + '</div>';
    document.body.appendChild(pop);
    const ta = pop.querySelector('textarea');
    ta.value = current;
    const rect = node.parentElement.getBoundingClientRect();
    const w = Math.min(420, window.innerWidth - 20);
    pop.style.left = Math.max(10, Math.min(rect.left, window.innerWidth - w - 10)) + 'px';
    pop.style.top = Math.min(window.innerHeight - 180, rect.bottom + 8) + 'px';
    state.popover = pop;
    ta.focus();
    ta.select();
    const save = () => {
      pushUndo();
      const val = ta.value.replace(/\s+/g, ' ').trim().slice(0, MAX_VALUE);
      const original = norm(node.__clioOrig || '');
      if (!val || val === original) delete state.overrides[key];
      else state.overrides[key] = val;
      touch(); /* copie sur l'appareil d'abord, envoi ensuite */
      apply();
      updateCount();
      refreshStatus();
      schedulePublish();
      closePopover();
    };
    pop.querySelector('[data-ce-save]').addEventListener('click', save);
    pop.querySelector('[data-ce-cancel]').addEventListener('click', closePopover);
    const revert = pop.querySelector('[data-ce-revert]');
    if (revert) revert.addEventListener('click', () => {
      pushUndo();
      delete state.overrides[key];
      touch();
      apply();
      updateCount();
      refreshStatus();
      schedulePublish();
      closePopover();
    });
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); closePopover(); }
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); }
    });
  }

  /* ---------------- événements ---------------- */
  function bind() {
    document.addEventListener('click', (e) => {
      if (!state.editMode) return;
      if (e.target.closest && e.target.closest('[data-clio-edit-ui]')) return;
      const el = e.target.closest && e.target.closest('[data-ce-text]');
      if (!el) return;
      e.preventDefault();
      e.stopPropagation();
      const node = nearestText(el);
      if (node) openPopover(node);
    }, true);

    document.addEventListener('mousemove', (e) => {
      if (!state.editMode) return;
      if (e.target.closest && e.target.closest('[data-clio-edit-ui]')) { hideHint(); return; }
      const el = e.target.closest && e.target.closest('[data-ce-text]');
      if (!el) { hideHint(); return; }
      showHint(el);
    }, { passive: true });
    document.addEventListener('scroll', hideHint, { passive: true });

    /* Réapplication permanente, édition ou non : tout écran régénéré
       retrouve les textes modifiés. */
    const mo = new MutationObserver((mutations) => {
      if (state.applying) return;
      if (!state.editMode && !count()) return;
      const relevant = mutations.some((m) => {
        const el = m.target.nodeType === 1 ? m.target : m.target.parentElement;
        return el && !(el.closest && el.closest('[data-clio-edit-ui]'));
      });
      if (relevant) scheduleApply();
    });
    mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true });

    window.addEventListener('online', () => { if (state.pending) publish(); });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && state.pending) publish();
    });
    window.addEventListener('beforeunload', (e) => {
      if (state.pending && state.editMode) { e.preventDefault(); e.returnValue = ''; }
    });
  }

  /* ---------------- démarrage ---------------- */
  function init() {
    injectStyle();
    const local = readLocal();
    state.overrides = local.texts;
    state.updatedAt = local.at;
    state.pending = local.pending;
    bind();
    apply();
    connect();
    if (state.pending) armRetry();
    const wantEdit = /(?:^|[?&])(?:clioedit|edit)=1(?:&|$)/.test(location.search);
    if (unlockValid() && wantEdit) setUnlocked();
    else if (wantEdit) showStartButton();
  }

  /* Point d'entrée unique pour les boutons « Modifier les textes »
     intégrés aux activités : même mode partout. */
  window.ClioEdit = {
    open() {
      if (state.editMode) return;
      showStartButton();
      requestUnlock();
    },
    isEditing() { return state.editMode; }
  };

  /* Suivi en direct des eleves : charge sur TOUTES les activites, de la
     meme facon (il n'etait present que sur 2 activites sur 5, d'ou des
     eleves invisibles dans la surveillance). Le script de suivi
     s'exclut lui-meme pour le professeur et en mode edition. */
  function loadSuivi() {
    try {
      if (window.__clioSuivi) return;
      if (/(?:^|[?&])(?:clioedit|edit|prof)=1(?:&|$)/.test(location.search)) return;
      const conf = {
        proj_regimes: ['Régimes totalitaires', '[data-member-field="firstName"]', ''],
        proj_grece: ['Les cités grecques', '#name1, #name2', ''],
        proj_egypte: ["Mystère en Égypte", 'input[placeholder="Prénom"]', ''],
        proj_littoraux: ['Habiter les littoraux', '[data-answer="eleve-nom"]', ''],
        proj_monument: ['Le monument aux morts de Montpellier', '', '1']
      }[PROJECT];
      if (!conf) return;
      const el = document.createElement('script');
      el.src = 'https://yhglasalle.github.io/clio/clio-suivi.js?v=20261216';
      el.dataset.project = PROJECT;
      el.dataset.title = conf[0];
      if (conf[1]) el.dataset.name = conf[1];
      if (conf[2]) el.dataset.ask = conf[2];
      document.head.appendChild(el);
    } catch (e) {}
  }


  /* Identite obligatoire des le debut, sur toutes les activites :
     nom et prenom des deux eleves du binome, sinon pas d'acces.
     L'identite est recopiee dans les champs de l'activite et gardee
     sur l'appareil pour ne pas la redemander a chaque ouverture. */
  const ID_KEY = 'clio.identity.' + PROJECT;
  function readIdentity() {
    try {
      const v = JSON.parse(localStorage.getItem(ID_KEY) || 'null');
      const ok = (m) => m && m.first && m.last;
      if (v && ok(v.a) && (v.solo || ok(v.b)) && (!v.trinome || ok(v.c))) return v;
    } catch (e) {}
    return null;
  }
  function fillField(el, value) {
    if (!el || !value) return;
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function applyIdentity(id) {
    const full = (m) => (m.first + ' ' + m.last).trim();
    const members = id.solo ? [id.a] : id.trinome ? [id.a, id.b, id.c] : [id.a, id.b];
    try {
      sessionStorage.setItem('clio.suivi.nom.' + PROJECT, members.map(full).join(' & '));
      if (id.classe) sessionStorage.setItem('clio.suivi.classe.' + PROJECT, id.classe);
    } catch (e) {}
    if (PROJECT === 'proj_regimes') {
      document.dispatchEvent(new CustomEvent('clio-identity', { detail: members }));
      if (id.classe) fillField(document.querySelector('#className'), id.classe);
      document.querySelectorAll('[data-member-field="firstName"]').forEach((el, i) => { if (members[i]) fillField(el, members[i].first); });
      document.querySelectorAll('[data-member-field="lastName"]').forEach((el, i) => { if (members[i]) fillField(el, members[i].last); });
    } else if (PROJECT === 'proj_grece') {
      fillField(document.querySelector('#name1'), full(id.a));
      fillField(document.querySelector('#name2'), id.solo ? '' : members.slice(1).map(full).join(' & '));
    } else if (PROJECT === 'proj_egypte') {
      document.querySelectorAll('input[placeholder="Prénom"]').forEach((el, i) => fillField(el, members[i] ? full(members[i]) : ''));
    } else if (PROJECT === 'proj_littoraux') {
      document.querySelectorAll('[data-answer="eleve-nom"]').forEach((el) => fillField(el, members.map(full).join(' & ')));
    }
    /* La demande de prenom du suivi devient inutile. */
    document.querySelectorAll('[data-clio-suivi] form').forEach((form) => {
      const box = form.closest('[data-clio-suivi]');
      if (box) box.remove();
    });
  }
  function identityFromActivity() {
    /* Activite deja commencee avec une identite complete : pas de blocage. */
    if (PROJECT === 'proj_regimes') {
      const firsts = Array.from(document.querySelectorAll('[data-member-field="firstName"]')).map((el) => el.value.trim());
      const lasts = Array.from(document.querySelectorAll('[data-member-field="lastName"]')).map((el) => el.value.trim());
      const filled = firsts.map((first, i) => ({ first, last: lasts[i] || '' })).filter((m) => m.first && m.last);
      if (filled.length && filled.length === firsts.length) {
        const classEl = document.querySelector('#className');
        return {
          a: filled[0], b: filled[1] || { first: '', last: '' }, c: filled[2] || { first: '', last: '' },
          solo: filled.length === 1, trinome: filled.length === 3,
          classe: classEl ? classEl.value.trim() : ''
        };
      }
    }
    return null;
  }
  /* Habillage de la fenetre d'identite dans le style de chaque activite. */
  const ID_THEMES = {
    proj_regimes: { bg: 'rgba(47,39,32,.66)', card: '#f7f2e7', ink: '#2f2720', mute: '#6f5b40', accent: '#8b2f2f', onAccent: '#fffaf0', line: '#b9a17f', input: '#fffaf0', radius: '6px', title: 'Georgia,"Iowan Old Style",serif', font: 'system-ui,-apple-system,"Segoe UI",Roboto,sans-serif', kicker: 'ENQUÊTE · RÉGIMES TOTALITAIRES' },
    proj_grece: { bg: 'rgba(2,7,11,.82)', card: '#0a141c', ink: '#f4ead6', mute: '#bcb09a', accent: '#e2b264', onAccent: '#0a141c', line: 'rgba(226,178,100,.4)', input: '#071a24', radius: '14px', title: 'Georgia,"Iowan Old Style",serif', font: '-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif', kicker: 'LE MONDE DES CITÉS GRECQUES' },
    proj_egypte: { bg: 'rgba(7,11,16,.85)', card: '#0b1118', ink: '#f3e9d6', mute: '#b8ab94', accent: '#e8b44a', onAccent: '#0b1118', line: 'rgba(232,180,74,.4)', input: '#070b10', radius: '14px', title: 'Georgia,"Times New Roman",serif', font: '"Segoe UI",system-ui,-apple-system,sans-serif', kicker: 'MYSTÈRE EN ÉGYPTE' },
    proj_littoraux: { bg: 'rgba(16,43,45,.55)', card: '#FFFDF7', ink: '#102B2D', mute: '#6F7E78', accent: '#0E7C86', onAccent: '#ffffff', line: '#DED4C0', input: '#FBF6E9', radius: '20px', title: '"Fraunces","Iowan Old Style",Georgia,serif', font: '"Inter",-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif', kicker: 'HABITER LES LITTORAUX' },
    proj_monument: { bg: 'rgba(8,46,54,.6)', card: '#fbf6ec', ink: '#122b33', mute: '#46616a', accent: '#0f6b6b', onAccent: '#ffffff', line: '#f1e4cd', input: '#fffdf7', radius: '18px', title: '"Avenir Next","Trebuchet MS","Segoe UI",system-ui,sans-serif', font: '"Avenir Next","Trebuchet MS","Segoe UI",system-ui,sans-serif', kicker: 'LE MONUMENT AUX MORTS DE MONTPELLIER' }
  };
  /* Ouverture par classe : le professeur choisit pour quelles classes
     l'activite est ouverte (panneau Clio). On verifie la classe saisie
     avant de laisser entrer. Sans reponse du serveur apres 1,8 s, on
     laisse entrer (meme regle que la porte generale). */
  function normClass(v) {
    return String(v || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/eme/g, 'e').replace(/[^a-z0-9]/g, '');
  }
  function checkClassAllowed(classe, cb) {
    let done = false;
    const finish = (allowed) => { if (!done) { done = true; cb(allowed); } };
    try {
      if (typeof mqtt === 'undefined') { finish(true); return; }
      let gate = null, labels = null;
      const timer = setTimeout(() => finish(true), 1800);
      const decide = () => {
        if (!gate) return;
        if (gate.open === false) { clearTimeout(timer); finish(false); return; }
        if (!gate.classes) { clearTimeout(timer); finish(true); return; }
        if (!labels) return; /* attendre les noms de classes */
        clearTimeout(timer);
        const mine = normClass(classe);
        const allowed = Object.entries(gate.classes).some(([cid, on]) => {
          if (!on) return false;
          const label = labels[cid] && labels[cid].label;
          return normClass(cid) === mine || (label && normClass(label) === mine);
        });
        finish(allowed);
      };
      BROKERS.forEach((url) => {
        let c;
        try {
          c = mqtt.connect(url, { clientId: 'clio-gate-' + Math.random().toString(16).slice(2), clean: true, connectTimeout: 5000, reconnectPeriod: 0 });
        } catch (e) { return; }
        c.on('connect', () => {
          c.subscribe(ROOT + '/project/' + PROJECT, { qos: 1 });
          c.subscribe(ROOT + '/students/v1', { qos: 1 });
        });
        c.on('message', (topic, payload) => {
          let data = null;
          try { data = JSON.parse(String(payload)); } catch (e) { return; }
          if (!data || typeof data !== 'object') return;
          if (topic === ROOT + '/project/' + PROJECT && typeof data.open === 'boolean') { gate = data; decide(); }
          if (topic === ROOT + '/students/v1' && data.levels) { labels = data.levels; decide(); }
          if (done) { try { c.end(true); } catch (e) {} }
        });
        c.on('error', () => {});
        setTimeout(() => { try { c.end(true); } catch (e) {} }, 4000);
      });
    } catch (e) { finish(true); }
  }
  function identityGate() {
    try {
      if (window.top !== window.self) return;
      if (/(?:^|[?&])(?:clioedit|edit|prof)=1(?:&|$)/.test(location.search)) return;
      if (unlockValid()) return;
      /* Fenetre a chaque ouverture de l'activite, pre-remplie avec
         l'identite deja connue sur cet appareil. */
      const known = readIdentity() || identityFromActivity();
      const t = ID_THEMES[PROJECT] || ID_THEMES.proj_regimes;
      let mode = known ? (known.solo ? 1 : known.trinome ? 3 : 2) : 2;
      const box = document.createElement('div');
      box.setAttribute('data-clio-identity', '');
      box.style.cssText = 'position:fixed;inset:0;z-index:2147483500;background:' + t.bg + ';display:flex;align-items:center;justify-content:center;padding:18px;font-family:' + t.font + ';overflow:auto';
      const field = (id, label, ph, value) => '<label style="display:block;font-size:13px;font-weight:600;color:' + t.mute + ';margin-bottom:10px">' + label
        + '<input id="' + id + '" maxlength="40" autocomplete="off" placeholder="' + ph + '" value="' + String(value || '').replace(/"/g, '&quot;') + '" style="display:block;width:100%;box-sizing:border-box;font-size:17px;padding:11px;border:1px solid ' + t.line + ';border-radius:10px;margin-top:4px;background:' + t.input + ';color:' + t.ink + '"></label>';
      const modeBtn = (n, label) => '<button type="button" data-mode="' + n + '" style="flex:1;padding:12px 6px;font-size:15px;font-weight:700;border-radius:11px;cursor:pointer;border:1px solid ' + t.line + ';background:transparent;color:' + t.ink + '">' + label + '</button>';
      box.innerHTML = '<form style="background:' + t.card + ';color:' + t.ink + ';border:1px solid ' + t.line + ';border-radius:' + t.radius + ';padding:26px;max-width:450px;width:100%;box-shadow:0 24px 60px rgba(0,0,0,.4)">'
        + '<div style="font-size:11px;letter-spacing:.16em;font-weight:700;color:' + t.accent + ';margin-bottom:8px">' + t.kicker + '</div>'
        + '<div style="font-family:' + t.title + ';font-size:26px;font-weight:700;margin-bottom:6px">Qui êtes-vous ?</div>'
        + '<div style="font-size:14px;color:' + t.mute + ';margin-bottom:16px">Pour commencer l’activité, écrivez le <strong>prénom et le nom</strong> de chaque élève du groupe.</div>'
        + field('clio-id-classe', 'Classe', 'Ex. : 3e B', known && known.classe)
        + '<div style="display:flex;gap:8px;margin:4px 0 18px" role="group" aria-label="Nombre d’élèves">'
        + modeBtn(1, '1 · Je travaille seul') + modeBtn(2, '2 · Binôme') + modeBtn(3, '3 · Trinôme')
        + '</div>'
        + '<div style="font-weight:700;margin-bottom:6px">Élève 1</div>'
        + field('clio-id-a-first', 'Prénom', 'Prénom', known && known.a.first)
        + field('clio-id-a-last', 'Nom', 'Nom', known && known.a.last)
        + '<div id="clio-id-b-block"><div style="font-weight:700;margin:8px 0 6px">Élève 2</div>'
        + field('clio-id-b-first', 'Prénom', 'Prénom', known && known.b && known.b.first)
        + field('clio-id-b-last', 'Nom', 'Nom', known && known.b && known.b.last) + '</div>'
        + '<div id="clio-id-c-block"><div style="font-weight:700;margin:8px 0 6px">Élève 3</div>'
        + field('clio-id-c-first', 'Prénom', 'Prénom', known && known.c && known.c.first)
        + field('clio-id-c-last', 'Nom', 'Nom', known && known.c && known.c.last) + '</div>'
        + '<div data-err style="color:#c0392b;font-size:14px;min-height:18px;margin:4px 0 8px"></div>'
        + '<button style="width:100%;font-size:17px;font-weight:700;padding:13px;border:0;border-radius:11px;background:' + t.accent + ';color:' + t.onAccent + ';cursor:pointer">Commencer l’activité</button></form>';
      document.body.appendChild(box);
      const val = (id) => box.querySelector('#' + id).value.trim().replace(/\s+/g, ' ');
      const syncMode = () => {
        box.querySelector('#clio-id-b-block').hidden = mode === 1;
        box.querySelector('#clio-id-c-block').hidden = mode !== 3;
        box.querySelectorAll('[data-mode]').forEach((btn) => {
          const on = Number(btn.dataset.mode) === mode;
          btn.style.background = on ? t.accent : 'transparent';
          btn.style.color = on ? t.onAccent : t.ink;
          btn.style.borderColor = on ? t.accent : t.line;
          btn.setAttribute('aria-pressed', String(on));
        });
      };
      box.querySelectorAll('[data-mode]').forEach((btn) => {
        btn.addEventListener('click', () => { mode = Number(btn.dataset.mode); syncMode(); });
      });
      syncMode();
      setTimeout(() => { const f = box.querySelector('#clio-id-a-first'); if (f && !f.value) f.focus(); }, 60);
      box.querySelector('form').addEventListener('submit', (e) => {
        e.preventDefault();
        const id = {
          a: { first: val('clio-id-a-first'), last: val('clio-id-a-last') },
          b: { first: val('clio-id-b-first'), last: val('clio-id-b-last') },
          c: { first: val('clio-id-c-first'), last: val('clio-id-c-last') },
          solo: mode === 1,
          trinome: mode === 3,
          classe: val('clio-id-classe')
        };
        const missing = !id.classe || !id.a.first || !id.a.last
          || (mode >= 2 && (!id.b.first || !id.b.last))
          || (mode === 3 && (!id.c.first || !id.c.last));
        if (missing) {
          box.querySelector('[data-err]').textContent = !id.classe
            ? 'Il manque la classe.'
            : 'Il manque un prénom ou un nom : chaque élève du groupe doit être identifié.';
          return;
        }
        const btn = box.querySelector('form button:not([data-mode])');
        if (btn) { btn.disabled = true; btn.textContent = 'Vérification de la classe…'; }
        checkClassAllowed(id.classe, (allowed) => {
          if (!allowed) {
            box.querySelector('form').innerHTML =
              '<div style="font-family:' + t.title + ';font-size:24px;font-weight:700;margin-bottom:8px">Activité fermée pour ta classe</div>'
              + '<div style="font-size:15px;color:' + t.mute + ';margin-bottom:18px">Le professeur n’a pas ouvert cette activité pour les <strong>' + id.classe.replace(/</g, '&lt;') + '</strong>. Vérifie que la classe est bien écrite, ou attends qu’il l’ouvre pour ta classe.</div>'
              + '<button type="button" onclick="location.reload()" style="width:100%;font-size:16px;font-weight:700;padding:12px;border:0;border-radius:11px;background:' + t.accent + ';color:' + t.onAccent + ';cursor:pointer">Corriger la classe</button>';
            return;
          }
          try { localStorage.setItem(ID_KEY, JSON.stringify(id)); } catch (e2) {}
          applyIdentity(id);
          box.remove();
        });
      });
    } catch (e) {}
  }

  function bootAll() {
    init();
    /* Laisser l'activite restaurer son etat, puis identite, puis suivi. */
    setTimeout(() => { identityGate(); loadSuivi(); }, 700);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootAll);
  else bootAll();
})();
