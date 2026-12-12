/* ==================================================================
   Clio - edition des textes dans une activite interactive
   S'active avec ?clioedit=1 (ou apres deverrouillage dans la session).
   Les modifications sont gardees sur l'appareil et publiees sur le
   serveur de classe pour que les eleves voient les textes corriges.
   Aucune image n'est modifiee, aucune structure n'est touchee.
   ================================================================== */
(function () {
  'use strict';

  const script = document.currentScript;
  const PROJECT = (script && script.dataset.project)
    || document.documentElement.dataset.clioProject
    || 'activite';
  const BROKERS = [
    'wss://broker.emqx.io:8084/mqtt',
    'wss://test.mosquitto.org:8081/mqtt'
  ];
  const TOPIC = 'clio/edit/v1/' + PROJECT;
  const LS_KEY = 'clio.edit.' + PROJECT;
  const UNLOCK_KEY = 'clio.edit.unlocked.' + PROJECT;
  /* Empreinte SHA-256 du code professeur (via clio-auth.js si chargé). */
  const CODE_SHA256 = 'b96fab1c10a9c5c79dea6046fcdb512962e9bcea3a47c67be84c1c9a273d3b4a';
  const LOCK_KEY = 'clio_edit_lock';
  const UNLOCK_MINUTES = 240;

  const undoStack = [];
  function pushUndo() {
    undoStack.push(JSON.stringify(state.overrides));
    if (undoStack.length > 40) undoStack.shift();
  }
  function undoLast() {
    const last = undoStack.pop();
    if (!last) { setStatus('Rien à annuler'); return; }
    try { state.overrides = JSON.parse(last); } catch (e) { return; }
    writeLocal();
    apply();
    updateCount();
    schedulePublish();
    setStatus('Dernière modification annulée');
  }

  const state = {
    overrides: {},
    unlocked: false,
    editMode: false,
    applying: false,
    client: null,
    connected: false,
    publishTimer: 0,
    applyTimer: 0,
    hint: null,
    popover: null,
    bar: null,
    startButton: null,
    status: 'Hors ligne',
    hovered: null
  };

  /* ---------------- utilitaires ---------------- */
  const norm = (t) => String(t == null ? '' : t).replace(/\s+/g, ' ').trim();
  function hash(t) {
    let h = 0x811c9dc5;
    for (let i = 0; i < t.length; i += 1) { h ^= t.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return (h >>> 0).toString(16);
  }
  /* Textes reçus ou relus : clés au format attendu, valeurs bornées. */
  function cleanOverrides(v) {
    const out = {};
    if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
    let n = 0;
    for (const [k, val] of Object.entries(v)) {
      if (n >= 400) break;
      if (!/^[0-9a-f]{1,8}-\d{1,4}$/.test(k) || typeof val !== 'string') continue;
      out[k] = val.slice(0, 2000);
      n += 1;
    }
    return out;
  }
  function readLocal() {
    try { return cleanOverrides(JSON.parse(localStorage.getItem(LS_KEY) || '{}')); } catch (e) { return {}; }
  }
  function writeLocal() {
    try {
      if (Object.keys(state.overrides).length) localStorage.setItem(LS_KEY, JSON.stringify(state.overrides));
      else localStorage.removeItem(LS_KEY);
    } catch (e) {}
  }
  function unlockValid() {
    if (window.ClioAuth) return ClioAuth.proofValid(UNLOCK_KEY, CODE_SHA256);
    try {
      const raw = JSON.parse(sessionStorage.getItem(UNLOCK_KEY) || 'null');
      return !!(raw && raw.v === 2 && raw.h === CODE_SHA256 && raw.exp > Date.now());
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
  function count() { return Object.keys(state.overrides).length; }

  /* ---------------- application des textes ---------------- */
  function isSkipped(el) {
    return !!(el && el.closest && el.closest('script,style,noscript,template,textarea,option,select,input,[data-clio-edit-ui]'));
  }
  function apply() {
    if (state.applying || !document.body) return;
    state.applying = true;
    try {
      const counts = Object.create(null);
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        if (!node.nodeValue || !node.nodeValue.trim()) continue;
        const el = node.parentElement;
        if (!el || isSkipped(el)) continue;
        const orig = node.__clioOrig != null ? node.__clioOrig : node.nodeValue;
        if (!orig || !orig.trim()) continue;
        const base = hash(norm(orig));
        const idx = counts[base] || 0;
        counts[base] = idx + 1;
        const key = base + '-' + idx;
        node.__clioKey = key;
        node.__clioOrig = orig;
        el.setAttribute('data-ce-text', '');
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

  /* ---------------- serveur de classe ---------------- */
  function connect() {
    if (typeof mqtt === 'undefined') return;
    const url = BROKERS[0];
    try {
      state.client = mqtt.connect(url, {
        clientId: 'clio-edit-' + Math.random().toString(16).slice(2),
        clean: true,
        connectTimeout: 6000,
        reconnectPeriod: 6000
      });
    } catch (e) { return; }
    state.client.on('connect', () => {
      state.connected = true;
      state.client.subscribe(TOPIC, { qos: 1 });
      setStatus('Connecté');
      if (state.editMode && count()) schedulePublish();
    });
    state.client.on('close', () => { state.connected = false; setStatus('Hors ligne'); });
    state.client.on('error', () => {});
    state.client.on('message', (topic, payload) => {
      if (topic !== TOPIC) return;
      if (payload.length > 262144) return;
      let remote = {};
      try { remote = cleanOverrides(JSON.parse(payload.toString())); } catch (e) { return; }
      const local = readLocal();
      state.overrides = Object.keys(local).length ? local : remote;
      apply();
      updateCount();
    });
  }

  function schedulePublish() {
    clearTimeout(state.publishTimer);
    state.publishTimer = setTimeout(publish, 700);
  }
  function publish() {
    if (!state.client || !state.connected) { setStatus('Hors ligne : gardé sur cet appareil'); return; }
    state.client.publish(TOPIC, JSON.stringify(state.overrides), { qos: 1, retain: true }, (err) => {
      setStatus(err ? 'Publication impossible' : 'Publié pour les élèves');
    });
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
    pen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12.5l5 5L20 6.5"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>'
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

  function showStartButton() {
    if (state.startButton) { state.startButton.hidden = false; return; }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ce-start';
    btn.title = 'Mode édition des textes';
    btn.setAttribute('data-clio-edit-ui', '');
    btn.innerHTML = ICON.pen;
    btn.addEventListener('click', async () => {
      if (unlockValid()) { setUnlocked(); return; }
      if (window.ClioAuth) {
        const remaining = ClioAuth.lockRemaining(LOCK_KEY);
        if (remaining > 0) { window.alert(ClioAuth.lockMessage(remaining)); return; }
      }
      const code = window.prompt('Code professeur');
      if (code == null) return;
      if (await checkCode(code)) {
        if (window.ClioAuth) ClioAuth.lockReset(LOCK_KEY);
        setUnlocked();
      } else {
        const delay = window.ClioAuth ? ClioAuth.lockFail(LOCK_KEY) : 0;
        window.alert('Code incorrect.' + (delay ? ' ' + ClioAuth.lockMessage(delay) : ''));
      }
    });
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
        + '<span class="ce-status">' + state.status + '</span>'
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
        if (e.target.closest('[data-ce-publish]')) { publish(); return; }
        if (e.target.closest('[data-ce-undo]')) { undoLast(); return; }
        if (e.target.closest('[data-ce-reset]')) {
          if (!window.confirm('Rétablir tous les textes d’origine de cette activité ?')) return;
          pushUndo();
          state.overrides = {};
          writeLocal();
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
          if (state.startButton) state.startButton.hidden = false;
        }
      });
    }
    const local = readLocal();
    if (Object.keys(local).length) { state.overrides = { ...state.overrides, ...local }; apply(); }
    updateCount();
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
      + '<textarea></textarea>'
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
      const val = ta.value.replace(/\s+/g, ' ').trim();
      const original = norm(node.__clioOrig || '');
      if (!val || val === original) delete state.overrides[key];
      else state.overrides[key] = val;
      writeLocal();
      apply();
      updateCount();
      schedulePublish();
      closePopover();
    };
    pop.querySelector('[data-ce-save]').addEventListener('click', save);
    pop.querySelector('[data-ce-cancel]').addEventListener('click', closePopover);
    pop.querySelector('[data-ce-revert]')?.addEventListener('click', () => {
      pushUndo();
      delete state.overrides[key];
      writeLocal();
      apply();
      updateCount();
      schedulePublish();
      closePopover();
    });
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); closePopover(); }
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); }
    });
  }

  /* ---------------- evenements ---------------- */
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

    const mo = new MutationObserver(() => {
      if (!state.editMode || state.applying) return;
      clearTimeout(state.applyTimer);
      state.applyTimer = setTimeout(apply, 80);
    });
    mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  }

  /* ---------------- demarrage ---------------- */
  function init() {
    injectStyle();
    apply();
    bind();
    const wantEdit = /(?:^|[?&])clioedit=1(?:&|$)/.test(location.search);
    if (unlockValid()) setUnlocked();
    else if (wantEdit) showStartButton();
    const local = readLocal();
    if (Object.keys(local).length) { state.overrides = local; apply(); }
    connect();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
