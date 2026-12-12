import {
  META,
  BRIEFING,
  DOSSIERS,
  MECHANISMS,
  SORT_COLUMNS,
  SORT_ITEMS,
  GLOSSARY,
  BIBLIOGRAPHY,
  CONTROL_MODE,
  EVALUATION
} from "./content.js";
import { CATEGORIES, initMap, setMapData, buildFromSort, toSVG, toSVGFromData, undo, redo, zoomIn, zoomOut, fitView, addNode, startLink } from "./map.js";
import { saveState, loadState, clearState } from "./storage.js";
import {
  isSyncEnabled,
  normalizeCode,
  isValidCode,
  randomCode,
  createSession,
  openSession,
  publishCopy,
  fetchCopies,
  watchCopies
} from "./sync.js";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const STEP_LABELS = ["Briefing", "Enquête", "Mécanismes", "Comparer", "Carte", "Vérifier", "Correction"];
const SORT_COLUMN_IDS = SORT_COLUMNS.filter((c) => c.id !== "nuance").map((c) => c.id);

let state = null;
let saveTimer = null;
let mapReady = false;
let mapFittedVisible = false;
let conclusionBound = false;
let selectedSortItem = null;
let suppressSortClick = false;
let textOverrides = {};
let editMode = false;
/* Code professeur : seule son empreinte SHA-256 est dans le fichier. */
const TEACHER_SHA256 = "b96fab1c10a9c5c79dea6046fcdb512962e9bcea3a47c67be84c1c9a273d3b4a";
const TEACHER_KEY = "enquete-teacher";
const TEACHER_LOCK_KEY = "enquete-teacher-lock";
async function sha256hex(value) {
  if (!window.crypto || !crypto.subtle) return "";
  try {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(value).trim()));
    return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
  } catch (_) { return ""; }
}
function teacherProofValid() {
  try {
    const raw = JSON.parse(sessionStorage.getItem(TEACHER_KEY) || "null");
    return !!(raw && raw.v === 2 && raw.h === TEACHER_SHA256 && raw.exp > Date.now());
  } catch (_) { return false; }
}
const LOCK_DELAYS = [0, 0, 5000, 15000, 30000, 60000, 120000, 300000];
function lockRead() {
  try {
    const v = JSON.parse(localStorage.getItem(TEACHER_LOCK_KEY) || "null");
    if (!v || typeof v !== "object") return { n: 0, until: 0, at: 0 };
    if (Date.now() - (v.at || 0) > 15 * 60000 && !(v.until > Date.now())) return { n: 0, until: 0, at: 0 };
    return { n: Math.min(50, Math.max(0, Number(v.n) || 0)), until: Number(v.until) || 0, at: Number(v.at) || 0 };
  } catch (_) { return { n: 0, until: 0, at: 0 }; }
}
function lockFail() {
  const v = lockRead();
  v.n += 1; v.at = Date.now();
  const delay = LOCK_DELAYS[Math.min(v.n, LOCK_DELAYS.length - 1)];
  v.until = delay ? Date.now() + delay : 0;
  try { localStorage.setItem(TEACHER_LOCK_KEY, JSON.stringify(v)); } catch (_) {}
  return delay;
}
function lockMessage(ms) {
  const sec = Math.ceil(ms / 1000);
  return "Trop d'essais. Réessaie dans " + (sec >= 60 ? Math.ceil(sec / 60) + " min" : sec + " s") + ".";
}
let teacherMode = teacherProofValid();
try { localStorage.removeItem("enquete-teacher"); } catch (_) {}

function applyTeacherMode() {
  const item = $(".teacher-tab-item");
  if (item) item.hidden = !teacherMode;
  if (!teacherMode && state && Number(state.step) === 6) state.step = 0;
}

function openTeacherDialog() {
  const dialog = $("#teacherDialog");
  if (!dialog) return;
  const input = $("#teacherCodeInput");
  const message = $("#teacherCodeMessage");
  if (message) message.textContent = "";
  if (input) input.value = "";
  dialog.showModal();
  setTimeout(() => input && input.focus(), 60);
}

async function submitTeacherCode() {
  const input = $("#teacherCodeInput");
  const message = $("#teacherCodeMessage");
  const remaining = Math.max(0, lockRead().until - Date.now());
  if (remaining > 0) {
    if (message) message.textContent = lockMessage(remaining);
    return;
  }
  const value = input ? input.value.trim() : "";
  if ((await sha256hex(value)) !== TEACHER_SHA256) {
    const delay = lockFail();
    if (message) message.textContent = "Code incorrect." + (delay ? " " + lockMessage(delay) : "");
    if (input) { input.value = ""; input.select(); }
    return;
  }
  teacherMode = true;
  try {
    localStorage.removeItem(TEACHER_LOCK_KEY);
    sessionStorage.setItem(TEACHER_KEY, JSON.stringify({ v: 2, h: TEACHER_SHA256, exp: Date.now() + 6 * 3600000 }));
  } catch (_) {}
  applyTeacherMode();
  const dialog = $("#teacherDialog");
  if (dialog) dialog.close();
  if (editAfterLogin) {
    startEditFromClio();
    return;
  }
  toast("Espace professeur ouvert.");
  goToStep(6, false);
}

let editAfterLogin = false;

function openEditFromClio() {
  if (teacherMode) startEditFromClio();
  else openTeacherDialog();
}

function startEditFromClio() {
  editAfterLogin = false;
  if (!teacherMode) return;
  goToStep(0, false);
  if (!editMode) setEditMode(true);
}

/* ---------- Textes modifiables par le professeur ---------- */

function textTarget(key) {
  const parts = String(key || "").split(".");
  const root = parts[0];
  if (root === "briefing") return { obj: BRIEFING, rest: parts.slice(1) };
  if (root === "evaluation") return { obj: EVALUATION, rest: parts.slice(1) };
  if (root === "dossier") {
    const dossier = DOSSIERS.find((d) => d.id === parts[1]);
    return dossier ? { obj: dossier, rest: parts.slice(2) } : null;
  }
  if (root === "question") {
    for (const dossier of DOSSIERS) {
      const question = dossier.questions.find((q) => q.id === parts[1]);
      if (question) return { obj: question, rest: parts.slice(2) };
    }
    return null;
  }
  if (root === "mechanism") {
    const mechanism = MECHANISMS.find((m) => m.id === parts[1]);
    return mechanism ? { obj: mechanism, rest: parts.slice(2) } : null;
  }
  if (root === "sort") {
    const item = SORT_ITEMS.find((i) => i.id === parts[1]);
    return item ? { obj: item, rest: parts.slice(2) } : null;
  }
  return null;
}

/* Seuls les textes éditables par le professeur peuvent être remplacés
   via le canal partagé : jamais réponses attendues, points, URL, id. */
const EDITABLE_TEXT = [
  /^briefing\.(mission|rules|warning|method)$/,
  /^briefing\.(intro|steps|objectives)\.\d{1,3}$/,
  /^dossier\.[A-Za-z0-9_-]+\.title$/,
  /^dossier\.[A-Za-z0-9_-]+\.texts\.\d{1,3}\.(title|paragraphs\.\d{1,3})$/,
  /^question\.[A-Za-z0-9_-]+\.(prompt|correction)$/,
  /^mechanism\.[A-Za-z0-9_-]+\.(label|feedback)$/,
  /^sort\.[A-Za-z0-9_-]+\.(text|feedback)$/,
  /^evaluation\.(map|conclusion)\.correction$/
];
const isEditableText = (key) => EDITABLE_TEXT.some((re) => re.test(key));

function setTextPath(target, rest, value) {
  let node = target.obj;
  for (let i = 0; i < rest.length - 1; i += 1) {
    if (rest[i] === "__proto__" || rest[i] === "constructor" || rest[i] === "prototype") return;
    node = node[rest[i]];
    if (!node || typeof node !== "object") return;
  }
  const last = rest[rest.length - 1];
  if (typeof node[last] !== "string") return;
  node[last] = value;
}

function applyTextOverrides() {
  Object.entries(textOverrides).slice(0, 400).forEach(([key, value]) => {
    if (typeof value !== "string" || !value.trim() || value.length > 4000) return;
    if (!isEditableText(key)) return;
    const target = textTarget(key);
    if (!target) return;
    try {
      setTextPath(target, target.rest, value);
    } catch (_) {}
  });
}

let sortExtra = [];
function loadSortExtras() {
  sortExtra = [];
  try { sortExtra = JSON.parse(textOverrides.__sort_extra || "[]") || []; } catch (e) { sortExtra = []; }
  sortExtra.forEach((item) => {
    if (!item || !item.id) return;
    if (SORT_ITEMS.some((x) => x.id === item.id)) return;
    SORT_ITEMS.push(item);
  });
}
function saveSortExtras() {
  if (sortExtra.length) textOverrides.__sort_extra = JSON.stringify(sortExtra);
  else delete textOverrides.__sort_extra;
  if (window.EnqueteTexts) window.EnqueteTexts.save({ ...textOverrides });
}

function addSortExtra() {
  const input = $("#sortExtraText");
  const select = $("#sortExtraColumn");
  const text = input ? input.value.trim() : "";
  if (!text) { if (input) input.focus(); return; }
  const item = {
    id: "sx-" + Date.now().toString(36),
    text,
    answer: select ? select.value : SORT_COLUMN_IDS[0],
    feedback: "Élément ajouté par le professeur.",
    points: 0.25,
    extra: true
  };
  SORT_ITEMS.push(item);
  sortExtra.push(item);
  delete state.sort[item.id];
  saveSortExtras();
  renderSort();
  toast("Tuile ajoutée.");
}

function removeSortExtra(id) {
  const index = SORT_ITEMS.findIndex((x) => x.id === id);
  if (index >= 0) SORT_ITEMS.splice(index, 1);
  sortExtra = sortExtra.filter((x) => x.id !== id);
  delete state.sort[id];
  saveSortExtras();
  renderSort();
  toast("Tuile supprimée.");
}

function renderSortExtraEditor() {
  const mount = $("#sortExtraEditor");
  if (!mount) return;
  mount.hidden = !editMode;
  if (!editMode) { mount.innerHTML = ""; return; }
  mount.innerHTML = `<div class="sort-extra-form">
      <input id="sortExtraText" type="text" maxlength="160" placeholder="Texte de la nouvelle tuile…" aria-label="Texte de la nouvelle tuile">
      <select id="sortExtraColumn" aria-label="Bonne colonne">${SORT_COLUMNS.filter((c) => c.id !== "nuance").map((c) => `<option value="${esc(c.id)}">${esc(c.label)}</option>`).join("")}</select>
      <button type="button" class="button primary small" id="sortExtraAdd">+ Ajouter la tuile</button>
    </div>
    ${sortExtra.length ? `<ul class="sort-extra-list">${sortExtra.map((i) => `<li><span>${esc(i.text)}</span><span class="muted">${esc(i.answer)}</span><button type="button" class="link-danger" data-sort-extra-del="${esc(i.id)}">Supprimer</button></li>`).join("")}</ul>` : ""}`;
  $("#sortExtraAdd")?.addEventListener("click", addSortExtra);
  $("#sortExtraText")?.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); addSortExtra(); } });
  mount.querySelectorAll("[data-sort-extra-del]").forEach((b) => b.addEventListener("click", () => removeSortExtra(b.dataset.sortExtraDel)));
}

function saveTextEdit(key, value) {
  if (!teacherMode || !isEditableText(key)) return;
  const target = textTarget(key);
  if (!target) return;
  try {
    setTextPath(target, target.rest, value);
  } catch (_) {}
  textOverrides[key] = value;
  if (window.EnqueteTexts) window.EnqueteTexts.save({ ...textOverrides });
}

function setEditMode(next) {
  if (next && !teacherMode) { openTeacherDialog(); return; }
  editMode = Boolean(next);
  document.body.classList.toggle("is-edit-mode", editMode);
  const button = $("#editContentButton");
  if (button) button.textContent = editMode ? "Terminer l’édition" : "Modifier les textes";
  const banner = $("#editBanner");
  if (banner) banner.hidden = !editMode;
  if (typeof renderSort === "function") renderSort();
  if (!editMode) {
    $('[data-edit][contenteditable]').forEach((el) => el.removeAttribute("contenteditable"));
  }
  toast(editMode ? "Clique sur un texte pour le changer." : "Textes enregistrés.");
}
let currentDossierId = null;
let toastTimer = null;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function esc(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeUrl(url) {
  return /^https:\/\//i.test(String(url || "")) ? String(url) : "#";
}

function slugify(value) {
  return String(value || "eleve")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase() || "eleve";
}

function emptyMember() {
  return { firstName: "", lastName: "" };
}

function defaultState() {
  return {
    version: 1,
    createdAt: new Date().toISOString(),
    updatedAt: null,
    studentName: "",
    group: {
      className: "",
      members: [emptyMember(), emptyMember()]
    },
    step: 0,
    submissionId: "",
    sentAt: "",
    dossiers: {},
    mechanisms: {},
    sort: {},
    sortChecked: false,
    map: { nodes: [], links: [], view: { x: 0, y: 0, s: 1 } },
    checklistManual: { nuance: false },
    conclusion: "",
    exportedAt: null
  };
}

function normalizeState(raw) {
  const base = defaultState();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const S = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
  const merged = { ...base };
  merged.version = 1;
  merged.createdAt = S(raw.createdAt, 40) || base.createdAt;
  merged.updatedAt = S(raw.updatedAt, 40) || null;
  merged.step = clamp(Number(raw.step) || 0, 0, 6);
  merged.submissionId = /^[A-Za-z0-9_-]{1,80}$/.test(String(raw.submissionId || "")) ? String(raw.submissionId) : "";
  merged.sentAt = S(raw.sentAt, 40);
  merged.studentName = S(raw.studentName, 120);
  merged.conclusion = S(raw.conclusion, 8000);
  merged.exportedAt = S(raw.exportedAt, 40) || null;
  if (raw.group && Array.isArray(raw.group.members)) {
    const members = raw.group.members
      .slice(0, 2)
      .map((member) => ({
        firstName: S(member && member.firstName, 60),
        lastName: S(member && member.lastName, 60)
      }));
    while (members.length < 2) members.push(emptyMember());
    merged.group = { className: S(raw.group.className, 60), members };
  } else {
    const legacy = merged.studentName.trim();
    const parts = legacy.split(/\s+/).filter(Boolean);
    const members = [emptyMember(), emptyMember()];
    if (legacy) {
      members[0] = {
        firstName: parts[0] || "",
        lastName: parts.slice(1).join(" ")
      };
    }
    merged.group = { className: "", members };
  }
  merged.dossiers = {};
  DOSSIERS.forEach((d) => {
    const answers = {};
    const rawAnswers = raw.dossiers && typeof raw.dossiers === "object" ? raw.dossiers[d.id]?.answers : null;
    d.questions.forEach((q) => { answers[q.id] = S(rawAnswers && rawAnswers[q.id], 8000); });
    merged.dossiers[d.id] = { answers, done: Boolean(raw.dossiers?.[d.id]?.done) };
  });
  merged.mechanisms = {};
  MECHANISMS.forEach((m) => {
    const c = raw.mechanisms && typeof raw.mechanisms === "object" ? raw.mechanisms[m.id] : null;
    merged.mechanisms[m.id] = {
      choice: ["urss", "allemagne", "both"].includes(c?.choice) ? c.choice : "",
      checked: Boolean(c?.checked)
    };
  });
  merged.sort = {};
  SORT_ITEMS.forEach((i) => {
    const c = raw.sort && typeof raw.sort === "object" ? raw.sort[i.id] : "";
    if (["commun", "urss", "allemagne", "nuance"].includes(c)) merged.sort[i.id] = c;
  });
  merged.sortChecked = Boolean(raw.sortChecked);
  merged.checklistManual = { nuance: Boolean(raw.checklistManual?.nuance) };
  merged.map =
    raw.map && Array.isArray(raw.map.nodes) && Array.isArray(raw.map.links)
      ? { nodes: raw.map.nodes.slice(0, 200), links: raw.map.links.slice(0, 400), view: raw.map.view }
      : { nodes: [], links: [], view: { x: 0, y: 0, s: 1 } };
  return merged;
}

function hasActivity(raw) {
  if (!raw) return false;
  return Boolean(
    raw.updatedAt ||
      raw.studentName ||
      (raw.group && (raw.group.className || (raw.group.members || []).some((m) => m.firstName || m.lastName))) ||
      raw.conclusion ||
      (raw.map && Array.isArray(raw.map.nodes) && raw.map.nodes.length)
  );
}

function memberFullName(member) {
  return `${String(member.firstName || "").trim()} ${String(member.lastName || "").trim()}`.trim();
}

function identityComplete() {
  const group = state.group || { className: "", members: [] };
  const members = group.members || [];
  return (
    String(group.className || "").trim().length > 0 &&
    members.length === 2 &&
    members.every((member) => member.firstName.trim() && member.lastName.trim())
  );
}

function groupNames(group = state.group) {
  return (group?.members || [])
    .map(memberFullName)
    .filter(Boolean)
    .join(", ");
}

function groupSummary() {
  const group = state.group || { className: "", members: [] };
  const count = (group.members || []).length;
  const className = String(group.className || "").trim();
  if (!className && !groupNames()) return "Identité à compléter";
  return `${className || "Classe ?"} · ${count} élève${count > 1 ? "s" : ""}`;
}

function answeredQuestionCount() {
  let total = 0;
  let answered = 0;
  for (const dossier of DOSSIERS) {
    const answers = state.dossiers[dossier.id]?.answers || {};
    for (const question of dossier.questions) {
      total += 1;
      if (String(answers[question.id] || "").trim()) answered += 1;
    }
  }
  return { total, answered };
}

function allDossierQuestionsAnswered() {
  const { total, answered } = answeredQuestionCount();
  return total > 0 && answered === total;
}

function allMechanismsChosen() {
  return MECHANISMS.every((m) => Boolean(state.mechanisms[m.id]?.choice));
}

function allSortPlaced() {
  return SORT_ITEMS.every((item) => Boolean(state.sort[item.id]));
}

function mapCreated() {
  const nodes = state.map?.nodes || [];
  const links = state.map?.links || [];
  return nodes.some((n) => n.category === "central") && nodes.length >= 5 && links.length >= 4;
}

function conclusionComplete() {
  return countSentences(state.conclusion) >= 3 && String(state.conclusion || "").trim().length >= 120;
}

function exportStatus() {
  const identity = identityComplete();
  const questions = allDossierQuestionsAnswered();
  const mechanisms = allMechanismsChosen();
  const sort = allSortPlaced();
  const map = mapCreated();
  const conclusion = conclusionComplete();
  const { total, answered } = answeredQuestionCount();
  const nodes = state.map?.nodes || [];
  const count = (cat) => nodes.filter((n) => n.category === cat).length;
  const sources = nodes.filter((n) => String(n.source || "").trim()).length;

  const missing = [];
  if (!identity) missing.push("Renseigne la classe et les prénoms/noms des deux élèves du binôme.");
  if (!questions) missing.push(`Réponds aux questions des dossiers (${answered}/${total}).`);
  if (!mechanisms) missing.push(`Classe les ${MECHANISMS.length} mécanismes dans la boîte à outils.`);
  if (!sort) missing.push(`Place les ${SORT_ITEMS.length} éléments du tri.`);
  if (!map) missing.push("Crée la carte mentale à partir de ton tri.");

  const warnings = [];
  if (map) {
    if (count("commun") < 3) warnings.push("Ajoute au moins 3 points communs.");
    if (count("urss") < 3) warnings.push("Ajoute au moins 3 éléments propres à l'URSS.");
    if (count("allemagne") < 3) warnings.push("Ajoute au moins 3 éléments propres à l'Allemagne nazie.");
  }

  return {
    identity,
    questions,
    mechanisms,
    sort,
    map,
    conclusion,
    blocking: identity && questions && mechanisms && sort && map,
    missing,
    warnings
  };
}

function handleEditClick(event) {
  if (!editMode) return;
  const el = event.target.closest("[data-edit]");
  if (!el) return;
  event.preventDefault();
  event.stopPropagation();
  el.setAttribute("contenteditable", "plaintext-only");
  el.focus();
}

function handleEditBlur(event) {
  const el = event.target.closest("[data-edit][contenteditable]");
  if (!el) return;
  const value = el.innerText.replace(/\s+/g, " ").trim();
  el.removeAttribute("contenteditable");
  if (!value) return;
  saveTextEdit(el.dataset.edit, value);
}

function isTyping() {
  const el = document.activeElement;
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
}

function toast(message) {
  const el = $("#toast");
  if (!el) return;
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 4200);
}

function setSaveStatus(message, tone) {
  const el = $("#saveStatus");
  if (!el) return;
  el.textContent = message;
  el.dataset.tone = tone || "";
}

async function saveNow() {
  if (!state) return;
  clearTimeout(saveTimer);
  state.updatedAt = new Date().toISOString();
  const ok = await saveState(state);
  if (ok) {
    const time = new Date().toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
    setSaveStatus("Enregistré à " + time, "ok");
  } else {
    setSaveStatus("Sauvegarde impossible — télécharge une sauvegarde.", "error");
  }
}

function scheduleSave() {
  if (!state) return;
  setSaveStatus("Enregistrement…", "pending");
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 380);
}

function renderBriefing() {
  const mission = $("#briefingMission");
  mission.textContent = BRIEFING.mission;
  mission.dataset.edit = "briefing.mission";

  $("#briefingIntro").innerHTML = BRIEFING.intro
    .map((paragraph, index) => `<p data-edit="briefing.intro.${index}">${esc(paragraph)}</p>`)
    .join("");

  $("#briefingSteps").innerHTML = BRIEFING.steps
    .map((step, index) => `<li data-edit="briefing.steps.${index}">${esc(step)}</li>`)
    .join("");

  const rules = $("#briefingRules");
  rules.textContent = BRIEFING.rules;
  rules.dataset.edit = "briefing.rules";

  const warning = $("#briefingWarning");
  warning.textContent = BRIEFING.warning;
  warning.dataset.edit = "briefing.warning";

  const method = $("#briefingMethod");
  method.textContent = BRIEFING.method;
  method.dataset.edit = "briefing.method";

  $("#objectivesList").innerHTML = BRIEFING.objectives
    .map((objective, index) => `<li data-edit="briefing.objectives.${index}">${esc(objective)}</li>`)
    .join("");
}

function renderMemberList() {
  const list = $("#memberList");
  if (!list) return;
  const members = state.group.members;
  list.innerHTML = members
    .map(
      (member, index) => `<div class="member-row">
        <span class="member-number" aria-hidden="true">${index + 1}</span>
        <label class="member-field">
          <span class="sr-only">Prénom de l'élève ${index + 1}</span>
          <input type="text" data-member-index="${index}" data-member-field="firstName" value="${esc(member.firstName)}" maxlength="30" placeholder="Prénom" autocomplete="off" />
        </label>
        <label class="member-field">
          <span class="sr-only">Nom de l'élève ${index + 1}</span>
          <input type="text" data-member-index="${index}" data-member-field="lastName" value="${esc(member.lastName)}" maxlength="30" placeholder="Nom" autocomplete="off" />
        </label>
        ${
          members.length > 3
            ? `<button type="button" class="member-remove" data-remove-member="${index}" aria-label="Retirer l'élève ${index + 1}">×</button>`
            : ""
        }
      </div>`
    )
    .join("");
}

function renderIdentitySummary() {
  const summary = $("#identitySummary");
  const warning = $("#identityWarning");
  const hint = $("#memberHint");
  const add = $("#addMember");
  const panel = $("#identityPanel");
  const complete = identityComplete();
  if (summary) summary.textContent = groupSummary();
  if (warning) warning.hidden = complete;
  if (hint) hint.textContent = "Binôme · 2 élèves";
  if (add) add.disabled = true;
  if (panel) panel.classList.toggle("is-incomplete", !complete);
  const classInput = $("#className");
  if (classInput && document.activeElement !== classInput) classInput.value = state.group.className || "";
}

function renderIdentity() {
  renderMemberList();
  renderIdentitySummary();
}

function bindIdentity() {
  const classInput = $("#className");
  if (classInput) {
    classInput.addEventListener("input", () => {
      state.group.className = classInput.value;
      renderIdentitySummary();
      updateChecklist();
      renderExportGate();
      scheduleSave();
    });
  }

  const list = $("#memberList");
  if (list) {
    list.addEventListener("input", (event) => {
      const index = Number(event.target.dataset.memberIndex);
      const field = event.target.dataset.memberField;
      if (!Number.isInteger(index) || !field || !state.group.members[index]) return;
      state.group.members[index][field] = event.target.value;
      renderIdentitySummary();
      updateChecklist();
      renderExportGate();
      scheduleSave();
    });
    list.addEventListener("click", (event) => {
      const remove = event.target.closest("[data-remove-member]");
      if (!remove) return;
      const index = Number(remove.dataset.removeMember);
      if (state.group.members.length <= 3) return;
      state.group.members.splice(index, 1);
      renderIdentity();
      updateChecklist();
      renderExportGate();
      scheduleSave();
    });
  }

  const add = $("#addMember");
  if (add) {
    add.addEventListener("click", () => {
      if (state.group.members.length >= 6) return;
      state.group.members.push(emptyMember());
      renderIdentity();
      const last = $("#memberList").lastElementChild;
      const firstInput = last ? last.querySelector("input") : null;
      if (firstInput) firstInput.focus();
      updateChecklist();
      renderExportGate();
      scheduleSave();
    });
  }
}

function renderDossiers() {
  const grid = $("#dossierGrid");
  if (!grid) return;
  grid.innerHTML = DOSSIERS.map((d) => {
    const progress = state.dossiers[d.id] || {};
    const answers = progress.answers || {};
    const answered = Object.values(answers).filter((v) => String(v || "").trim().length > 0).length;
    const done = Boolean(progress.done);
    return `<article class="dossier-card dossier-pocket regime-${esc(d.regimeClass)}">
      <span class="paperclip" aria-hidden="true"></span>
      <span class="dossier-stamp" aria-hidden="true">TOP SECRET</span>
      <span class="dossier-tab">Dossier ${String(d.number).padStart(2, "0")}</span>
      <span class="dossier-sticker">${esc(d.regime)}</span>
      <div class="dossier-label">
        <p class="dossier-hand">Pièce n° ${String(d.number).padStart(2, "0")} — à examiner</p>
        <h3 data-edit="dossier.${esc(d.id)}.title">${esc(d.title)}</h3>
        <p class="dossier-type">${esc(d.type)}</p>
        <p class="dossier-date">${esc(d.date)}</p>
      </div>
      <div class="dossier-foot">
        <span class="dossier-count">${d.texts.length} extraits</span>
        <span class="dossier-count">${answered}/${d.questions.length} réponses</span>
        <span class="dossier-count ${done ? "is-done" : ""}">${done ? "Terminé" : "À ouvrir"}</span>
      </div>
      <button type="button" class="dossier-open" data-dossier="${esc(d.id)}" aria-label="Ouvrir la pochette ${esc(d.title)}">${done ? "Rouvrir la pochette" : "Ouvrir la pochette"}</button>
    </article>`;
  }).join("");
  $$("[data-dossier]", grid).forEach((button) => {
    button.addEventListener("click", () => openDossier(button.dataset.dossier));
  });
}

function openDossier(id) {
  const dossier = DOSSIERS.find((d) => d.id === id);
  if (!dossier) return;
  currentDossierId = id;
  const progress = state.dossiers[id] || {};
  const answers = progress.answers || {};
  const done = Boolean(progress.done);

  $("#dossierDialogKicker").textContent = `Dossier ${dossier.number} · ${dossier.regime} · ${dossier.date}`;
  $("#dossierDialogTitle").textContent = dossier.title;

  const sourceLinks = [
    `<a href="${esc(safeUrl(dossier.url))}" target="_blank" rel="noopener noreferrer">${esc(dossier.urlLabel)}</a>`,
    ...(dossier.extraSources || []).map(
      (s) => `<a href="${esc(safeUrl(s.url))}" target="_blank" rel="noopener noreferrer">${esc(s.label)}</a>`
    )
  ].join("");

  const texts = dossier.texts
    .map(
      (t, ti) => `<section class="doc-text">
        <h3 data-edit="dossier.${esc(dossier.id)}.texts.${ti}.title">${esc(t.title)}</h3>
        ${t.paragraphs
          .map((p, pi) => `<p data-edit="dossier.${esc(dossier.id)}.texts.${ti}.paragraphs.${pi}">${esc(p)}</p>`)
          .join("")}
      </section>`
    )
    .join("");

  const questions = dossier.questions
    .map(
      (q, index) => `<div class="question" data-question="${esc(q.id)}">
        <label for="answer-${esc(q.id)}"><span class="question-number">Question ${index + 1}</span> <span data-edit="question.${esc(q.id)}.prompt">${esc(q.prompt)}</span></label>
        <textarea id="answer-${esc(q.id)}" data-qid="${esc(q.id)}" rows="3" maxlength="700" placeholder="${esc(q.placeholder || "Note ce que tu observes...")}">${esc(answers[q.id] || "")}</textarea>
        ${
          CONTROL_MODE
            ? ""
            : `<button type="button" class="text-button" data-hint="${esc(q.id)}" aria-expanded="false" aria-controls="hint-${esc(q.id)}">Voir une piste</button>
               <p class="hint" id="hint-${esc(q.id)}" hidden>${esc(q.hint)}</p>`
        }
      </div>`
    )
    .join("");

  $("#dossierContent").innerHTML = `
    <div class="dossier-meta">
      <p><strong>Nature :</strong> ${esc(dossier.type)}</p>
      <p><strong>Source :</strong> ${esc(dossier.source)}</p>
      <p class="source-links">${sourceLinks}</p>
    </div>
    ${
      dossier.caution
        ? `<p class="caution-note"><strong>Précaution :</strong> ${esc(dossier.caution)}</p>`
        : ""
    }
    <div class="doc-texts">${texts}</div>
    ${
      CONTROL_MODE
        ? ""
        : `<div class="takeaway-block">
            <button type="button" class="button secondary small" data-takeaway aria-expanded="false" aria-controls="takeaway-${esc(dossier.id)}">Afficher la synthèse du dossier</button>
            <div id="takeaway-${esc(dossier.id)}" class="takeaway" hidden>
              <p>${esc(dossier.takeaway)}</p>
            </div>
          </div>`
    }
    <h3 class="questions-title">Réponds aux questions</h3>
    <p class="muted">${CONTROL_MODE ? "Réponds avec tes mots, sans aide." : "Réponds avec tes mots. Une piste n'est pas la réponse : elle indique où chercher."}</p>
    <div class="questions">${questions}</div>
    <label class="done-check">
      <input type="checkbox" id="dossierDone" ${done ? "checked" : ""} />
      <span>J'ai terminé ce dossier</span>
    </label>
  `;

  const dialog = $("#dossierDialog");
  dialog.showModal();
  requestAnimationFrame(() => {
    const title = $("#dossierDialogTitle");
    if (title) title.focus();
  });
}

function bindDossierDialog() {
  const dialog = $("#dossierDialog");
  const content = $("#dossierContent");

  content.addEventListener("input", (event) => {
    const qid = event.target.dataset.qid;
    if (!qid || !currentDossierId) return;
    const prev = state.dossiers[currentDossierId] || { answers: {}, done: false };
    const answers = { ...(prev.answers || {}), [qid]: event.target.value };
    state.dossiers[currentDossierId] = { ...prev, answers };
    scheduleSave();
    updateChecklist();
  });

  content.addEventListener("change", (event) => {
    if (event.target.id === "dossierDone" && currentDossierId) {
      const prev = state.dossiers[currentDossierId] || { answers: {} };
      state.dossiers[currentDossierId] = { ...prev, done: event.target.checked };
      scheduleSave();
    }
  });

  content.addEventListener("click", (event) => {
    const hintButton = event.target.closest("[data-hint]");
    if (hintButton) {
      const qid = hintButton.dataset.hint;
      const hint = $("#hint-" + qid);
      if (hint) {
        hint.hidden = !hint.hidden;
        hintButton.setAttribute("aria-expanded", String(!hint.hidden));
        hintButton.textContent = hint.hidden ? "Voir une piste" : "Masquer la piste";
      }
      return;
    }
    const takeawayButton = event.target.closest("[data-takeaway]");
    if (takeawayButton) {
      const block = takeawayButton.parentElement.querySelector(".takeaway");
      if (block) {
        block.hidden = !block.hidden;
        takeawayButton.setAttribute("aria-expanded", String(!block.hidden));
        takeawayButton.textContent = block.hidden ? "Afficher la synthèse du dossier" : "Masquer la synthèse";
      }
    }
  });

  $("#dossierClose").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => {
    currentDossierId = null;
    renderDossiers();
    saveNow();
  });
}

function renderMechanisms() {
  const list = $("#mechanismList");
  if (!list) return;
  const choices = [
    { id: "urss", label: "URSS de Staline" },
    { id: "allemagne", label: "Allemagne nazie" },
    { id: "both", label: "Les deux" }
  ];
  const icons = ["◉", "⚑", "⌘", "▣", "✉", "⚒", "☍", "◈", "✶"];
  const chosenCount = MECHANISMS.filter((m) => Boolean(state.mechanisms[m.id]?.choice)).length;
  list.innerHTML = `
    <div class="toolbox-head">
      <div>
        <p class="kicker">Boîte à outils</p>
        <h3>Les mécanismes du pouvoir</h3>
        <p>Classe chaque outil dans le ou les régimes concernés. Tu peux revenir sur tes choix.</p>
      </div>
      <div class="toolbox-progress">
        <strong id="toolboxProgress">${chosenCount}/${MECHANISMS.length}</strong>
        <span>outils classés</span>
      </div>
    </div>
    <div class="toolbox-grid">
      ${MECHANISMS.map((m, index) => {
        const saved = state.mechanisms[m.id] || {};
        const choice = saved.choice || "";
        const checked = Boolean(saved.checked && choice);
        const correct = checked && choice === m.answer;
        return `<article class="mechanism tool-card" data-mechanism="${esc(m.id)}">
          <div class="tool-card-top">
            <span class="tool-number">Outil ${String(index + 1).padStart(2, "0")}</span>
            <span class="tool-icon" aria-hidden="true">${icons[index] || "◆"}</span>
          </div>
          <p class="mechanism-label" data-edit="mechanism.${esc(m.id)}.label">${esc(m.label)}</p>
          <div class="segmented stamp-choices" role="radiogroup" aria-label="${esc(m.label)}">
            ${choices
              .map(
                (c) =>
                  `<button type="button" role="radio" aria-checked="${choice === c.id}" class="${choice === c.id ? "is-chosen" : ""}" data-choice="${c.id}">${esc(c.label)}</button>`
              )
              .join("")}
          </div>
          ${
            CONTROL_MODE
              ? ""
              : `<div class="mechanism-footer">
                  <button type="button" class="button secondary small" data-check="${esc(m.id)}">Vérifier</button>
                  <div class="feedback ${checked ? (correct ? "is-correct" : "is-wrong") : ""}" ${checked ? "" : "hidden"}>
                    <p><strong>${correct ? "Cela correspond." : "À revoir."}</strong> ${esc(m.feedback)}</p>
                    <p class="muted">Réponse attendue : ${esc(
                      m.answer === "both" ? "les deux régimes" : m.answer === "urss" ? "l'URSS de Staline" : "l'Allemagne nazie"
                    )}</p>
                  </div>
                </div>`
          }
        </article>`;
      }).join("")}
    </div>`;
}

function bindMechanisms() {
  const list = $("#mechanismList");
  if (!list) return;
  list.addEventListener("click", (event) => {
    const choiceButton = event.target.closest("[data-choice]");
    if (choiceButton) {
      const card = choiceButton.closest("[data-mechanism]");
      const id = card.dataset.mechanism;
      const choice = choiceButton.dataset.choice;
      const prev = state.mechanisms[id] || {};
      state.mechanisms[id] = { ...prev, choice, checked: false };
      $$("[data-choice]", card).forEach((b) => {
        const active = b.dataset.choice === choice;
        b.classList.toggle("is-chosen", active);
        b.setAttribute("aria-checked", String(active));
      });
      const feedback = $(".feedback", card);
      if (feedback) {
        feedback.hidden = true;
        feedback.classList.remove("is-correct", "is-wrong");
      }
      const chosen = MECHANISMS.filter((m) => Boolean(state.mechanisms[m.id]?.choice)).length;
      const progress = $("#toolboxProgress");
      if (progress) progress.textContent = `${chosen}/${MECHANISMS.length}`;
      scheduleSave();
      updateChecklist();
      return;
    }
    const checkButton = event.target.closest("[data-check]");
    if (checkButton) {
      const id = checkButton.dataset.check;
      const saved = state.mechanisms[id] || {};
      if (!saved.choice) {
        toast("Choisis d'abord un régime.");
        return;
      }
      state.mechanisms[id] = { ...saved, checked: true };
      const mechanism = MECHANISMS.find((m) => m.id === id);
      const card = checkButton.closest("[data-mechanism]");
      const feedback = $(".feedback", card);
      const correct = saved.choice === mechanism.answer;
      if (feedback) {
        feedback.hidden = false;
        feedback.classList.toggle("is-correct", correct);
        feedback.classList.toggle("is-wrong", !correct);
        const title = $("strong", feedback);
        if (title) title.textContent = correct ? "Cela correspond." : "À revoir.";
      }
      scheduleSave();
    }
  });
}

function renderSort() {
  const pool = $("#sortPool");
  const board = $("#sortBoard");
  if (!pool || !board) return;

  const unplaced = SORT_ITEMS.filter((item) => !state.sort[item.id]);
  pool.innerHTML = unplaced.length
    ? unplaced
        .map(
          (item) => `<div class="sort-item ${selectedSortItem === item.id ? "is-selected" : ""}" data-sort-id="${esc(item.id)}">
            <button type="button" class="sort-item-main" data-sort-id="${esc(item.id)}" data-edit="sort.${esc(item.id)}.text">${esc(item.text)}</button>
            ${item.extra && editMode ? `<button type="button" class="sort-extra-del" data-sort-item-del="${esc(item.id)}" aria-label="Supprimer cette tuile">×</button>` : ""}
          </div>`
        )
        .join("")
    : `<p class="muted">Tous les éléments sont placés. Tu peux encore les déplacer.</p>`;

  renderSortExtraEditor();

  board.innerHTML = SORT_COLUMNS.filter((col) => col.id !== "nuance").map((col) => {
    const items = SORT_ITEMS.filter((item) => state.sort[item.id] === col.id);
    return `<section class="sort-column column-${esc(col.id)}" data-column="${esc(col.id)}" aria-labelledby="col-${esc(col.id)}">
      <div class="sort-column-head">
        <h3 id="col-${esc(col.id)}"><span class="col-icon" aria-hidden="true">${esc(CATEGORIES[col.id] ? CATEGORIES[col.id].icon : "•")}</span> ${esc(col.label)} <span class="col-count">${items.length}</span></h3>
        ${col.stamp ? `<span class="column-stamp" aria-hidden="true">${esc(col.stamp)}</span>` : ""}
        <p>${esc(col.hint)}</p>
      </div>
      <div class="sort-items">
        ${
          items.length
            ? items
                .map((item) => {
                  const checked = !CONTROL_MODE && state.sortChecked;
                  const correct = checked && state.sort[item.id] === item.answer;
                  const wrong = checked && state.sort[item.id] !== item.answer;
                  return `<div class="sort-item is-placed ${selectedSortItem === item.id ? "is-selected" : ""} ${correct ? "is-correct" : ""} ${wrong ? "is-wrong" : ""}" data-sort-id="${esc(item.id)}">
                    <button type="button" class="sort-item-main" data-sort-id="${esc(item.id)}">${esc(item.text)}</button>
                    <button type="button" class="sort-remove" data-remove="${esc(item.id)}" aria-label="Retirer ${esc(item.text)}">×</button>
                  </div>`;
                })
                .join("")
            : `<p class="empty-column">Dépose ici un élément.</p>`
        }
      </div>
      <button type="button" class="sort-place" data-place="${esc(col.id)}">Placer l'élément sélectionné ici</button>
    </section>`;
  }).join("");

  const instruction = $("#sortInstruction");
  if (instruction) {
    if (selectedSortItem) {
      const item = SORT_ITEMS.find((i) => i.id === selectedSortItem);
      instruction.textContent = `Élément sélectionné : « ${item ? item.text : ""} ». Choisis une colonne.`;
    } else {
      instruction.textContent = "Aucun élément sélectionné. Touche un élément, puis une colonne.";
    }
  }
  updateMapEmpty();
  renderSortFeedback();
}

function renderSortFeedback() {
  const panel = $("#sortFeedback");
  if (!panel) return;
  if (CONTROL_MODE) {
    panel.innerHTML = "";
    return;
  }
  if (!state.sortChecked) {
    panel.innerHTML = "";
    return;
  }
  const placed = SORT_ITEMS.filter((item) => state.sort[item.id]);
  if (!placed.length) {
    panel.innerHTML = `<p class="muted">Place d'abord quelques éléments pour vérifier ton tri.</p>`;
    return;
  }
  const correct = placed.filter((item) => state.sort[item.id] === item.answer).length;
  const details = SORT_ITEMS.map((item) => {
    const col = state.sort[item.id];
    if (!col) {
      return `<li class="pending"><strong>${esc(item.text)}</strong> — à placer.</li>`;
    }
    const ok = col === item.answer;
    return `<li class="${ok ? "ok" : "wrong"}">
      <strong>${esc(item.text)}</strong>
      <span class="tag">${esc(SORT_COLUMNS.find((c) => c.id === col)?.label || col)}</span>
      <span>${ok ? "Bien placé." : "À revoir."} ${esc(item.feedback)}</span>
    </li>`;
  }).join("");
  panel.innerHTML = `<div class="feedback-head"><h3>Tri vérifié</h3><p>${correct} élément(s) bien placé(s) sur ${placed.length} placé(s).</p></div><ul class="sort-feedback-list">${details}</ul>`;
}

function placeSortItem(id, column) {
  if (!SORT_ITEMS.some((item) => item.id === id) || !SORT_COLUMN_IDS.includes(column)) return;
  state.sort[id] = column;
  state.sortChecked = false;
  selectedSortItem = null;
  scheduleSave();
  renderSort();
  updateChecklist();
  requestAnimationFrame(() => {
    const el = document.querySelector(`.sort-item[data-sort-id="${id}"] .sort-item-main`);
    if (el) el.focus();
  });
  toast("Élément placé. Tu peux le déplacer ou vérifier ton tri.");
}

function bindSort() {
  document.addEventListener("click", (event) => {
    const del = event.target.closest("[data-sort-item-del]");
    if (!del) return;
    event.preventDefault();
    event.stopPropagation();
    removeSortExtra(del.dataset.sortItemDel);
  }, true);
  const board = $("#sortBoard");
  const pool = $("#sortPool");
  if (!board || !pool) return;

  function selectItem(id) {
    selectedSortItem = selectedSortItem === id ? null : id;
    renderSort();
    requestAnimationFrame(() => {
      const el = document.querySelector(`.sort-item[data-sort-id="${id}"] .sort-item-main`);
      if (el) el.focus();
    });
  }

  function handleClick(event) {
    if (suppressSortClick) return;
    const remove = event.target.closest("[data-remove]");
    if (remove) {
      event.stopPropagation();
      delete state.sort[remove.dataset.remove];
      state.sortChecked = false;
      scheduleSave();
      renderSort();
      updateChecklist();
      return;
    }
    const item = event.target.closest("[data-sort-id]");
    if (item) {
      const id = item.closest(".sort-item")?.dataset.sortId || item.dataset.sortId;
      if (id) selectItem(id);
      return;
    }
    const place = event.target.closest("[data-place]");
    if (place) {
      if (!selectedSortItem) {
        toast("Sélectionne d'abord un élément.");
        return;
      }
      placeSortItem(selectedSortItem, place.dataset.place);
      return;
    }
    const column = event.target.closest(".sort-column");
    if (column) {
      if (!selectedSortItem) {
        toast("Sélectionne d'abord un élément.");
        return;
      }
      placeSortItem(selectedSortItem, column.dataset.column);
    }
  }

  board.addEventListener("click", handleClick);
  pool.addEventListener("click", handleClick);

  /* Glisser-déposer au doigt (iPad) ou à la souris */
  let pointerDrag = null;

  function clearDropHighlight() {
    $$(".sort-column.is-over").forEach((column) => column.classList.remove("is-over"));
  }

  function handlePointerDown(event) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const item = event.target.closest(".sort-item");
    if (!item || event.target.closest(".sort-remove")) return;
    pointerDrag = {
      id: item.dataset.sortId,
      item,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
      ghost: null
    };
  }

  function handlePointerMove(event) {
    if (!pointerDrag) return;
    const drag = pointerDrag;
    if (!drag.moved) {
      if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 8) return;
      drag.moved = true;
      const rect = drag.item.getBoundingClientRect();
      const ghost = drag.item.cloneNode(true);
      ghost.classList.add("sort-ghost");
      ghost.style.width = `${rect.width}px`;
      ghost.style.height = `${rect.height}px`;
      document.body.appendChild(ghost);
      drag.ghost = ghost;
      drag.item.classList.add("is-dragging");
      document.body.classList.add("is-sort-dragging");
    }
    event.preventDefault();
    if (drag.ghost) {
      const rect = drag.ghost.getBoundingClientRect();
      drag.ghost.style.left = `${event.clientX - rect.width / 2}px`;
      drag.ghost.style.top = `${event.clientY - 18}px`;
    }
    clearDropHighlight();
    const under = document.elementFromPoint(event.clientX, event.clientY);
    const column = under ? under.closest(".sort-column") : null;
    if (column) column.classList.add("is-over");
  }

  function handlePointerUp(event) {
    if (!pointerDrag) return;
    const drag = pointerDrag;
    pointerDrag = null;
    document.body.classList.remove("is-sort-dragging");
    clearDropHighlight();
    if (drag.ghost) drag.ghost.remove();
    drag.item.classList.remove("is-dragging");
    if (!drag.moved) return;
    suppressSortClick = true;
    setTimeout(() => {
      suppressSortClick = false;
    }, 250);
    const under = document.elementFromPoint(event.clientX, event.clientY);
    const column = under ? under.closest(".sort-column") : null;
    if (column) {
      placeSortItem(drag.id, column.dataset.column);
      return;
    }
    if (under && under.closest("#sortPool")) {
      delete state.sort[drag.id];
      state.sortChecked = false;
      scheduleSave();
      renderSort();
      updateChecklist();
    }
  }

  [board, pool].forEach((zone) => zone.addEventListener("pointerdown", handlePointerDown));
  document.addEventListener("pointermove", handlePointerMove, { passive: false });
  document.addEventListener("pointerup", handlePointerUp);
  document.addEventListener("pointercancel", handlePointerUp);

  function dragStart(event) {
    const item = event.target.closest(".sort-item");
    if (!item) return;
    event.dataTransfer.setData("text/plain", item.dataset.sortId);
    event.dataTransfer.effectAllowed = "move";
    item.classList.add("is-dragging");
  }
  function dragEnd(event) {
    const item = event.target.closest(".sort-item");
    if (item) item.classList.remove("is-dragging");
  }
  function dragOver(event) {
    const column = event.target.closest(".sort-column");
    if (!column) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    column.classList.add("is-over");
  }
  function dragLeave(event) {
    const column = event.target.closest(".sort-column");
    if (column) column.classList.remove("is-over");
  }
  function drop(event) {
    const column = event.target.closest(".sort-column");
    if (!column) return;
    event.preventDefault();
    column.classList.remove("is-over");
    const id = event.dataTransfer.getData("text/plain");
    if (id) placeSortItem(id, column.dataset.column);
  }

  [board, pool].forEach((zone) => {
    zone.addEventListener("dragstart", dragStart);
    zone.addEventListener("dragend", dragEnd);
    zone.addEventListener("dragover", dragOver);
    zone.addEventListener("dragleave", dragLeave);
    zone.addEventListener("drop", drop);
  });

  $("#sortCheck").addEventListener("click", () => {
    if (CONTROL_MODE) return;
    state.sortChecked = true;
    scheduleSave();
    renderSort();
    const panel = $("#sortFeedback");
    if (panel) panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
  });

  $("#sortReset").addEventListener("click", () => {
    if (!Object.keys(state.sort).length) return;
    if (!window.confirm("Effacer tous les placements du tri ?")) return;
    state.sort = {};
    state.sortChecked = false;
    selectedSortItem = null;
    scheduleSave();
    renderSort();
    updateChecklist();
  });
}

function countSentences(text) {
  const clean = String(text || "").trim();
  if (!clean) return 0;
  const matches = clean.match(/[.!?…]+/g);
  return matches ? matches.length : clean.length > 30 ? 1 : 0;
}

function checklistItems() {
  const nodes = (state.map && state.map.nodes) || [];
  const links = (state.map && state.map.links) || [];
  const count = (cat) => nodes.filter((n) => n.category === cat).length;
  const sources = nodes.filter((n) => String(n.source || "").trim().length > 0).length;
  const sentences = countSentences(state.conclusion);
  const conclusionOk = sentences >= 3 && state.conclusion.trim().length >= 120;
  const { total, answered } = answeredQuestionCount();
  return [
    {
      id: "identity",
      ok: identityComplete(),
      label: "L'identité du binôme est complète (classe + 2 noms).",
      tip: "Ouvre « Identité du groupe » en haut à droite."
    },
    {
      id: "questions",
      ok: allDossierQuestionsAnswered(),
      label: `Toutes les questions sont répondues (${answered}/${total}).`,
      tip: "Ouvre chaque dossier et complète les réponses."
    },
    {
      id: "mechanisms",
      ok: allMechanismsChosen(),
      label: `Les ${MECHANISMS.length} mécanismes sont classés.`,
      tip: "Utilise la boîte à outils de l'étape 3."
    },
    {
      id: "sort",
      ok: allSortPlaced(),
      label: `Les ${SORT_ITEMS.length} éléments du tri sont placés.`,
      tip: "Termine le tri de l'étape 4."
    },
    {
      id: "map",
      ok: mapCreated(),
      label: "La carte a été créée à partir du tri.",
      tip: "Utilise le bouton « Créer la carte à partir de mon tri »."
    },
    { id: "central", ok: nodes.some((n) => n.category === "central"), label: "Un sujet central est présent.", tip: "La carte doit partir du sujet central." },
    { id: "commun", ok: count("commun") >= 3, label: "Au moins 3 points communs.", tip: "Pense au parti unique, à la propagande, à la police politique." },
    { id: "urss", ok: count("urss") >= 3, label: "Au moins 3 éléments propres à l'URSS.", tip: "Collectivisation, plans, Goulag, Grande Terreur..." },
    { id: "allemagne", ok: count("allemagne") >= 3, label: "Au moins 3 éléments propres à l'Allemagne nazie.", tip: "Lois de Nuremberg, autarcie, réarmement, Führer..." },
    { id: "links", ok: links.length >= 4, label: "Au moins 4 liens relient les idées.", tip: "Relie les branches au sujet central, puis les exemples aux branches." },
    { id: "conclusion", ok: conclusionOk, label: "La conclusion fait au moins 3 phrases.", tip: "Rédige 3 à 5 phrases dans l'étape Vérifier." },
  ];
}

function renderChecklist() {
  const list = $("#checklist");
  if (!list) return;
  const items = checklistItems();
  const okCount = items.filter((i) => i.ok).length;
  list.innerHTML =
    items
      .map((item) => {
        const tip = CONTROL_MODE ? "" : item.tip;
        return `<li class="${item.ok ? "is-ok" : "is-todo"}" data-check-id="${esc(item.id)}">
            <span class="check-icon" aria-hidden="true">${item.ok ? "✓" : "○"}</span>
            <span class="check-body"><strong>${esc(item.label)}</strong>${tip && !item.ok ? `<span class="check-tip">${esc(tip)}</span>` : ""}</span>
          </li>`;
      })
      .join("") +
    `<li class="check-summary">${
      okCount === items.length
        ? "Tous les critères sont remplis. Relis une dernière fois avant l'export."
        : `${okCount} critère(s) sur ${items.length} rempli(s).`
    }</li>`;
}

function updateChecklist() {
  const list = $("#checklist");
  if (!list) return;
  renderChecklist();
  renderExportGate();
}

function renderExportGate() {
  const status = exportStatus();
  const button = $("#previewButton");
  if (button) {
    button.disabled = !status.blocking;
    button.setAttribute("aria-disabled", String(!status.blocking));
    button.title = status.blocking
      ? "Exporter le dossier en PDF"
      : "Complète les éléments manquants avant d'exporter.";
  }
  const gate = $("#exportGate");
  const sendButton = $("#sendTeacherButton");
  if (sendButton) {
    sendButton.disabled = !status.blocking;
    sendButton.title = status.blocking
      ? "Envoyer le travail au professeur"
      : "Complète les éléments manquants avant l'envoi.";
  }
  if (!gate) return;
  const missing = status.missing.length
    ? `<div class="gate-block"><p class="gate-title">Pour envoyer le dossier</p><ul>${status.missing
        .map((item) => `<li>${esc(item)}</li>`)
        .join("")}</ul></div>`
    : `<p class="gate-ok">Le dossier est complet : tu peux l'envoyer au professeur.</p>`;
  const warnings = status.warnings.length
    ? `<div class="gate-block gate-warn"><p class="gate-title">Pour améliorer la carte</p><ul>${status.warnings
        .map((item) => `<li>${esc(item)}</li>`)
        .join("")}</ul></div>`
    : "";
  gate.innerHTML = missing + warnings;
}

function bindChecklist() {
  const list = $("#checklist");
  if (!list) return;
  list.addEventListener("change", (event) => {
    if (event.target.id === "manualNuance") {
      state.checklistManual.nuance = event.target.checked;
      scheduleSave();
      updateChecklist();
    }
  });
  $("#checkRefresh").addEventListener("click", () => {
    updateChecklist();
    toast("Vérification mise à jour.");
  });
}

function updateConclusionCount() {
  const el = $("#conclusionCount");
  if (!el) return;
  const text = state.conclusion || "";
  const sentences = countSentences(text);
  el.textContent = `${text.length} caractère(s) · ${sentences} phrase(s)`;
}

function bindConclusion() {
  const input = $("#conclusionInput");
  if (!input) return;
  if (document.activeElement !== input) input.value = state.conclusion || "";
  updateConclusionCount();
  if (conclusionBound) return;
  conclusionBound = true;
  input.addEventListener("input", () => {
    state.conclusion = input.value;
    updateConclusionCount();
    updateChecklist();
    scheduleSave();
  });
}

function renderStep() {
  $$(".step").forEach((section) => {
    const n = Number(section.dataset.step);
    const active = n === state.step;
    section.hidden = !active;
    section.classList.toggle("is-active", active);
  });
  $$("#stepperList .step-button").forEach((button) => {
    const n = Number(button.dataset.stepTarget);
    button.classList.toggle("is-current", n === state.step);
    button.setAttribute("aria-current", n === state.step ? "step" : "false");
  });
  const bar = $("#progressBar");
  if (bar) bar.style.width = `${((state.step + 1) / STEP_LABELS.length) * 100}%`;
  updateMapEmpty();
  if (state.step === 5) updateChecklist();
  if (state.step === 6) renderAnswerKey();
}

function goToStep(step, focus = true) {
  const next = clamp(Number(step) || 0, 0, 6);
  if (next === 6 && !teacherMode) {
    openTeacherDialog();
    return;
  }
  state.step = next;
  const toastEl = $("#toast");
  if (toastEl) toastEl.hidden = true;
  clearTimeout(toastTimer);
  scheduleSave();
  renderStep();
  if (next === 4 && !mapFittedVisible) {
    requestAnimationFrame(() => {
      fitView();
      mapFittedVisible = true;
    });
  }
  if (focus) {
    const section = document.querySelector(`.step[data-step="${next}"]`);
    const heading = section ? section.querySelector("h2") : null;
    if (heading) {
      heading.setAttribute("tabindex", "-1");
      heading.focus({ preventScroll: false });
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
}

function updateMapEmpty() {
  const empty = $("#mapEmpty");
  if (!empty) return;
  const nodes = (state.map && state.map.nodes) || [];
  const total = SORT_ITEMS.length;
  const placed = SORT_ITEMS.filter((item) => Boolean(state.sort[item.id])).length;
  const button = $("#mapFromSort");
  const progress = $("#mapSortProgress");
  if (button) button.disabled = placed < total;
  if (progress) progress.textContent = `${placed} / ${total} éléments triés`;
  empty.hidden = nodes.length > 0;
}

function initMapOnce() {
  if (mapReady) return;
  initMap({
    viewport: $("#mapViewport"),
    world: $("#mapWorld"),
    nodes: $("#mapNodes"),
    links: $("#mapLinks"),
    inspector: $("#mapInspector"),
    outline: $("#mapOutline"),
    status: $("#mapStatus"),
    data: state.map,
    isActive: () => state.step === 4,
    onChange: (data) => {
      state.map = data;
      updateMapEmpty();
      updateChecklist();
      scheduleSave();
    }
  });
  mapReady = true;
  updateMapEmpty();
  setTimeout(() => {
    if (state.step === 4 && !mapFittedVisible) {
      fitView();
      mapFittedVisible = true;
    }
  }, 80);
}

function bindMapToolbar() {
  window.CLIO_MAP_READONLY = CONTROL_MODE;
  if (CONTROL_MODE) {
    document.body.classList.add("control-mode");
  } else {
    $("#mapAddNode").addEventListener("click", () => addNode());
    $("#mapStartLink").addEventListener("click", () => startLink());
    $("#mapUndo").addEventListener("click", () => undo());
    $("#mapRedo").addEventListener("click", () => redo());
  }
  $("#mapZoomIn").addEventListener("click", () => zoomIn());
  $("#mapZoomOut").addEventListener("click", () => zoomOut());
  $("#mapFit").addEventListener("click", () => fitView());

  $("#mapFromSort").addEventListener("click", () => buildFromSort(state.sort, SORT_ITEMS));

  const outlinePanel = $("#mapOutlinePanel");
  const outlineButton = $("#mapOutlineToggle");
  outlineButton.addEventListener("click", () => {
    outlinePanel.open = !outlinePanel.open;
    outlineButton.setAttribute("aria-pressed", String(outlinePanel.open));
    if (outlinePanel.open) outlinePanel.scrollIntoView({ behavior: "smooth", block: "nearest" });
  });
}

function renderGlossary() {
  const list = $("#glossaryList");
  if (!list) return;
  list.innerHTML = GLOSSARY.map((item) => `<div><dt>${esc(item.term)}</dt><dd>${esc(item.def)}</dd></div>`).join("");
}

function renderSources() {
  const list = $("#sourcesList");
  if (!list) return;
  const docs = BIBLIOGRAPHY.filter((b) => b.url);
  list.innerHTML = docs
    .map(
      (b) =>
        `<li>${esc(b.label)}${b.consulted ? ` <span class="muted">(consulté le ${esc(b.consulted)})</span>` : ""}<br><a href="${esc(safeUrl(b.url))}" target="_blank" rel="noopener noreferrer">${esc(b.url)}</a></li>`
    )
    .join("");
}

function answerText(value) {
  const text = String(value || "").trim();
  return text ? esc(text).replace(/\n/g, "<br>") : '<span class="print-empty">Non répondu.</span>';
}

function buildAnswersHTML() {
  return DOSSIERS.map((d) => {
    const answers = (state.dossiers[d.id] && state.dossiers[d.id].answers) || {};
    return `<section class="print-answers-group">
      <h3>Dossier ${d.number} — ${esc(d.title)} <span>· ${esc(d.regime)}</span></h3>
      <ol>
        ${d.questions
          .map(
            (q) => `<li>
              <p class="print-question">${esc(q.prompt)}</p>
              <p class="print-answer">${answerText(answers[q.id])}</p>
            </li>`
          )
          .join("")}
      </ol>
    </section>`;
  }).join("");
}

function buildMechanismsHTML() {
  const labels = { urss: "URSS de Staline", allemagne: "Allemagne nazie", both: "Les deux" };
  return `<ol class="print-choice-list">
    ${MECHANISMS.map((m) => {
      const choice = (state.mechanisms[m.id] && state.mechanisms[m.id].choice) || "";
      return `<li><span class="print-choice-q">${esc(m.label)}</span><span class="print-choice-a">${esc(labels[choice] || "Non répondu")}</span></li>`;
    }).join("")}
  </ol>`;
}

function buildSortHTML() {
  return `<ol class="print-choice-list">
    ${SORT_ITEMS.map((item) => {
      const column = state.sort[item.id];
      const label = column ? SORT_COLUMNS.find((c) => c.id === column)?.label || column : "Non placé";
      return `<li><span class="print-choice-q">${esc(item.text)}</span><span class="print-choice-a">${esc(label)}</span></li>`;
    }).join("")}
  </ol>`;
}

function buildPrintDoc() {
  const nodes = (state.map && state.map.nodes) || [];
  const names = groupNames() || "Groupe";
  const className = String(state.group.className || "").trim() || "Classe non renseignée";
  const date = new Date().toLocaleDateString("fr-FR");
  const svg = nodes.length ? toSVG() : "";
  const answersHtml = buildAnswersHTML();
  const mechanismsHtml = buildMechanismsHTML();
  const sortHtml = buildSortHTML();
  const groups = ["central", "commun", "urss", "allemagne", "preuve", "nuance"]
    .map((catId) => {
      const list = nodes.filter((n) => n.category === catId);
      if (!list.length) return "";
      return `<section class="print-group">
        <h3>${esc(CATEGORIES[catId].icon)} ${esc(CATEGORIES[catId].label)} <span>${list.length}</span></h3>
        <ul>
          ${list
            .map(
              (n) => `<li>
                <p class="print-node-title">${esc(n.title)}</p>
                ${n.note ? `<p>${esc(n.note)}</p>` : ""}
                <p class="print-source">Source : ${n.source ? esc(n.source) : "non renseignée"}${
                  n.sourceUrl ? ` — ${esc(n.sourceUrl)}` : ""
                }</p>
              </li>`
            )
            .join("")}
        </ul>
      </section>`;
    })
    .join("");

  const bibliography = BIBLIOGRAPHY.map((b) => {
    const url = b.url ? `<span class="print-url">${esc(b.url)}</span>` : "";
    const consulted = b.consulted ? ` (consulté le ${esc(b.consulted)})` : "";
    return `<li>${esc(b.label)}${consulted}${url ? `<br>${url}` : ""}</li>`;
  }).join("");

  const legend = Object.entries(CATEGORIES)
    .map(
      ([id, cat]) =>
        `<span class="print-legend-item"><span class="print-swatch cat-${esc(id)}">${esc(cat.icon)}</span> ${esc(cat.label)}</span>`
    )
    .join("");

  const conclusion = state.conclusion.trim()
    ? `<p>${esc(state.conclusion).replace(/\n/g, "<br>")}</p>`
    : `<p class="print-empty">Conclusion non rédigée.</p>`;

  return `<div class="print-doc">
    <header class="print-head">
      <p class="print-kicker">Contrôle d'histoire · ${esc(META.level)}</p>
      <h1>Dossier de contrôle : l'URSS de Staline et l'Allemagne nazie</h1>
      <p class="print-meta">Groupe : <strong>${esc(names)}</strong></p>
      <p class="print-meta">Classe : <strong>${esc(className)}</strong> · Date : ${esc(date)}</p>
    </header>

    <section class="print-section print-answers-section">
      <h2>Réponses de l'élève</h2>
      <p class="print-note">Réponses saisies dans l'application, reproduites sans correction automatique.</p>
      <h3 class="print-subtitle">Questions d'enquête</h3>
      ${answersHtml}
      <h3 class="print-subtitle">Mécanismes</h3>
      ${mechanismsHtml}
      <h3 class="print-subtitle">Tri comparatif</h3>
      ${sortHtml}
    </section>

    <section class="print-map-page">
      <header class="print-map-head">
        <p class="print-kicker">Carte mentale du groupe</p>
        <h1>URSS de Staline / Allemagne nazie</h1>
        <p class="print-meta">Groupe : <strong>${esc(names)}</strong> · Classe : <strong>${esc(className)}</strong></p>
        <div class="print-legend">${legend}</div>
      </header>
      ${svg ? `<div class="print-map-landscape">${svg}</div>` : `<p class="print-empty">La carte n'est pas encore commencée.</p>`}
      <p class="print-note">Carte réalisée par le groupe, dans la disposition qu'il a choisie. Les sources de chaque nœud sont détaillées page suivante.</p>
    </section>

    <section class="print-section print-detail-section">
      <h2>Détail des nœuds et des sources</h2>
      ${groups || `<p class="print-empty">Aucun nœud renseigné.</p>`}
    </section>

    <section class="print-section">
      <h2>Conclusion comparative</h2>
      ${conclusion}
    </section>

    <section class="print-section print-biblio">
      <h2>Sources et bibliographie</h2>
      <ul>${bibliography}</ul>
      <p class="print-note">Les notices EHNE, Histoire par l'image et USHMM sont des analyses secondaires ; les décrets, lois et la Constitution sont des textes primaires. Les faits et les chiffres sont cités d'après ces sources.</p>
    </section>

    <footer class="print-footer">
      <p>Dossier de contrôle réalisé le ${esc(date)}. Les réponses de l'élève sont reproduites telles quelles ; les sources sont citées.</p>
    </footer>
  </div>`;
}

function openPreview() {
  const status = exportStatus();
  if (!status.blocking) {
    toast("Complète d'abord l'identité, les questions et les étapes du dossier.");
    return;
  }
  const html = buildPrintDoc();
  const printDoc = $("#printDoc");
  const previewBody = $("#previewBody");
  if (printDoc) printDoc.innerHTML = html;
  if (previewBody) previewBody.innerHTML = html;
  const dialog = $("#previewDialog");
  if (dialog) dialog.showModal();
}

function printCurrent() {
  if (!exportStatus().blocking) {
    toast("Le dossier doit être complet avant l'impression.");
    return;
  }
  const previousTitle = document.title;
  const className = String(state.group.className || "").trim() || "groupe";
  const date = new Date().toISOString().slice(0, 10);
  const dialog = $("#previewDialog");
  const wasOpen = Boolean(dialog && dialog.open);
  if (wasOpen) dialog.close();
  document.title = `Dossier de controle ${className} — ${date}`;
  state.exportedAt = new Date().toISOString();
  saveNow();
  window.print();
  window.addEventListener(
    "afterprint",
    () => {
      document.title = previousTitle;
      if (wasOpen) dialog.showModal();
    },
    { once: true }
  );
}

function backup() {
  const className = String(state.group.className || "").trim() || "groupe";
  const date = new Date().toISOString().slice(0, 10);
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `sauvegarde-enquete-${slugify(className)}-${date}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  toast("Sauvegarde téléchargée. Garde ce fichier pour pouvoir reprendre ailleurs.");
}

const CLASS_CODE_KEY = "enquete-classe-code-v1";
/* La correction et la création des codes de session se font dans Clio. */
const CLIO_CORRECTION_URL = "https://yhglasalle.github.io/clio/#/correction";
let pendingSubmission = null;
let classCode = "";

function readStoredValue(key) {
  try {
    return localStorage.getItem(key) || "";
  } catch (_) {
    return "";
  }
}

function writeStoredValue(key, value) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch (_) {
    /* stockage indisponible : la session reste valable pour la page ouverte */
  }
}

function formatPoints(value) {
  return Number(value).toLocaleString("fr-FR", { maximumFractionDigits: 2 });
}

async function copyTextToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (_) {
    return false;
  }
}

function bytesToBase64Url(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const QUESTION_IDS = DOSSIERS.flatMap((dossier) => dossier.questions.map((question) => question.id));
const MECHANISM_IDS = MECHANISMS.map((mechanism) => mechanism.id);
const SORT_IDS = SORT_ITEMS.map((item) => item.id);
const MECHANISM_CODES = { urss: "u", allemagne: "a", both: "b" };
const MECHANISM_FROM_CODE = { u: "urss", a: "allemagne", b: "both" };
const COLUMN_CODES = { commun: "c", urss: "u", allemagne: "a", nuance: "n" };
const COLUMN_FROM_CODE = { c: "commun", u: "urss", a: "allemagne", n: "allemagne" };

/** Forme compacte : réduit le lien de correction sans rien perdre du contenu. */
function compactSubmission(submission) {
  const answers = QUESTION_IDS.map((questionId) => {
    const dossier = DOSSIERS.find((d) => d.questions.some((q) => q.id === questionId));
    return String(submission.dossiers?.[dossier.id]?.answers?.[questionId] || "");
  });
  const mechanisms = MECHANISM_IDS.map((id) => MECHANISM_CODES[submission.mechanisms?.[id]?.choice] || "").join("");
  const sort = SORT_IDS.map((id) => COLUMN_CODES[submission.sort?.[id]] || "").join("");
  const nodes = (submission.map?.nodes || []).map((node) => [
    node.id,
    node.category,
    Math.round(Number(node.x) || 0),
    Math.round(Number(node.y) || 0),
    Math.round(Number(node.w) || 0),
    Math.round(Number(node.h) || 0),
    node.shape || "rounded",
    node.title || "",
    node.note || "",
    node.source || "",
    node.sourceUrl || ""
  ]);
  const links = (submission.map?.links || []).map((link) => [link.from, link.to, link.label || ""]);
  return {
    v: 2,
    id: submission.id,
    at: submission.submittedAt,
    g: [
      submission.group?.className || "",
      (submission.group?.members || []).map((member) => [member.firstName || "", member.lastName || ""])
    ],
    a: answers,
    m: mechanisms,
    s: sort,
    n: nodes,
    l: links,
    c: submission.conclusion || ""
  };
}

function expandSubmission(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Format de copie inconnu");
  if (payload.version === 1) {
    const clean = normalizeState(payload);
    return { ...clean, id: clean.submissionId, submittedAt: String(payload.submittedAt || "").slice(0, 40) };
  }
  if (payload.v !== 2) throw new Error("Format de copie inconnu");
  const dossiers = {};
  DOSSIERS.forEach((dossier) => {
    const answers = {};
    dossier.questions.forEach((question) => {
      const index = QUESTION_IDS.indexOf(question.id);
      answers[question.id] = typeof payload.a?.[index] === "string" ? payload.a[index].slice(0, 8000) : "";
    });
    dossiers[dossier.id] = { answers };
  });
  const mechanisms = {};
  MECHANISM_IDS.forEach((id, index) => {
    const choice = MECHANISM_FROM_CODE[payload.m?.[index]] || "";
    mechanisms[id] = { choice };
  });
  const sort = {};
  SORT_IDS.forEach((id, index) => {
    const column = COLUMN_FROM_CODE[payload.s?.[index]] || "";
    if (column) sort[id] = column;
  });
  const nodes = (Array.isArray(payload.n) ? payload.n.slice(0, 200) : []).filter(Array.isArray).map((row, index) => ({
    id: row[0] || `n-${index}`,
    category: row[1] || "commun",
    x: Number(row[2]) || 0,
    y: Number(row[3]) || 0,
    w: Number(row[4]) || undefined,
    h: Number(row[5]) || undefined,
    shape: row[6] || "rounded",
    title: row[7] || "Idée",
    note: row[8] || "",
    source: row[9] || "",
    sourceUrl: row[10] || ""
  }));
  const links = (Array.isArray(payload.l) ? payload.l.slice(0, 400) : [])
    .filter((row) => row && row[0] && row[1])
    .map((row, index) => ({ id: `l-${index}`, from: row[0], to: row[1], label: row[2] || "" }));
  return {
    version: 1,
    id: payload.id,
    submittedAt: payload.at,
    group: {
      className: String(payload.g?.[0] || "").slice(0, 60),
      members: (Array.isArray(payload.g?.[1]) ? payload.g[1].slice(0, 4) : []).map((m) => ({ firstName: String(Array.isArray(m) ? m[0] || "" : "").slice(0, 60), lastName: String(Array.isArray(m) ? m[1] || "" : "").slice(0, 60) }))
    },
    dossiers,
    mechanisms,
    sort,
    map: { nodes, links },
    conclusion: typeof payload.c === "string" ? payload.c.slice(0, 8000) : ""
  };
}

async function encodeCopy(submission) {
  const json = JSON.stringify(compactSubmission(submission));
  if (typeof CompressionStream !== "undefined") {
    try {
      const stream = new Blob([json]).stream().pipeThrough(new CompressionStream("deflate-raw"));
      const buffer = await new Response(stream).arrayBuffer();
      return "z" + bytesToBase64Url(new Uint8Array(buffer));
    } catch (_) {
      /* repli sans compression */
    }
  }
  return "j" + bytesToBase64Url(new TextEncoder().encode(json));
}

function buildSubmission() {
  if (!state.submissionId) {
    state.submissionId = `copie-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    saveNow();
  }
  return {
    version: 1,
    id: state.submissionId,
    group: JSON.parse(JSON.stringify(state.group)),
    dossiers: JSON.parse(JSON.stringify(state.dossiers)),
    mechanisms: JSON.parse(JSON.stringify(state.mechanisms)),
    sort: { ...state.sort },
    map: JSON.parse(JSON.stringify(state.map)),
    conclusion: state.conclusion,
    submittedAt: new Date().toISOString()
  };
}

/** Corrigés et barème, modifiables en mode édition (repris par Clio pour corriger). */
function renderAnswerKey() {
  const mount = $("#answerKey");
  if (!mount) return;
  const columnLabel = (id) => SORT_COLUMNS.find((c) => c.id === id)?.label || id;
  const mechanismLabels = { urss: "URSS de Staline", allemagne: "Allemagne nazie", both: "Les deux" };
  const item = (title, points, key, text, answer = "") => `<article class="correction-item">
      <div class="correction-item-head"><span class="correction-label">${esc(title)}</span><span class="bareme">${formatPoints(points)} pt</span></div>
      ${answer ? `<p class="correction-question">${answer}</p>` : ""}
      <div class="correction-key"><span>Corrigé</span><p data-edit="${esc(key)}">${esc(text || "Corrigé non renseigné.")}</p></div>
    </article>`;
  mount.innerHTML = `<div class="correction-document">
    <header class="correction-head"><div><p class="kicker">Pour le professeur</p><h3>Corrigés et barème</h3>
      <p class="muted">En mode édition, clique sur un corrigé pour le changer.</p></div></header>
    <section class="correction-block"><h3>Questions d'enquête</h3>
      ${DOSSIERS.map((dossier) => `<div class="correction-dossier"><h4>Dossier ${dossier.number} — ${esc(dossier.title)}</h4>
        ${dossier.questions.map((q) => item("Question", q.points, `question.${q.id}.correction`, q.correction, esc(q.prompt))).join("")}</div>`).join("")}
    </section>
    <section class="correction-block"><h3>Boîte à outils — mécanismes</h3>
      ${MECHANISMS.map((m) => item("Mécanisme", m.points, `mechanism.${m.id}.feedback`, m.feedback, `${esc(m.label)} <strong>→ ${esc(mechanismLabels[m.answer] || m.answer)}</strong>`)).join("")}
    </section>
    <section class="correction-block"><h3>Tri comparatif</h3>
      ${SORT_ITEMS.map((i) => item("Tri", i.points, `sort.${i.id}.feedback`, i.feedback, `${esc(i.text)} <strong>→ ${esc(columnLabel(i.answer))}</strong>`)).join("")}
    </section>
    <section class="correction-block"><h3>Carte mentale et conclusion</h3>
      ${item("Carte mentale", EVALUATION.map.points, "evaluation.map.correction", EVALUATION.map.correction)}
      ${item("Conclusion", EVALUATION.conclusion.points, "evaluation.conclusion.correction", EVALUATION.conclusion.correction)}
    </section>
  </div>`;
}

async function openSendDialog() {
  const status = exportStatus();
  if (!status.blocking) {
    toast("Complète d'abord le dossier avant de l'envoyer.");
    return;
  }
  renderSendBlock();
  const others = $("#sendOtherWays");
  if (others) others.hidden = false;
  try {
    const submission = buildSubmission();
    const code = await encodeCopy(submission);
    const link = new URL(window.location.href);
    link.search = "?copie=" + encodeURIComponent(code);
    link.hash = "";
    pendingSubmission = submission;
    $("#sendLink").value = link.toString();
    $("#sendCode").value = code;
    $("#sendDialog").showModal();
  } catch (_) {
    toast("Impossible de préparer le lien de correction.");
  }
}

/* ---------------- Session de classe (envoi direct) ---------------- */

/* ---------------- Envoi direct côté élève ---------------- */

function renderSendBlock() {
  const mount = $("#sendSyncBlock");
  const others = $("#sendOtherWays");
  if (!mount) return;
  if (!isSyncEnabled()) {
    mount.innerHTML = "";
    mount.hidden = true;
    if (others) others.hidden = true;
    if (others) others.open = true;
    return;
  }
  mount.hidden = false;
  if (classCode) {
    const already = Boolean(state && state.sentAt);
    mount.innerHTML = `
      <div class="send-class">
        <p class="kicker">Classe</p>
        <p class="send-class-code">${esc(classCode)}</p>
        <button type="button" class="button primary" id="sendToClassButton">${already ? "Renvoyer la copie" : "Envoyer ma copie au professeur"}</button>
        <p class="hint" id="sendStatus" role="status" aria-live="polite">${already ? "Copie déjà envoyée. Un nouvel envoi remplace la précédente." : ""}</p>
        <button type="button" class="button ghost small" id="resetClassButton">Ce n'est pas ma classe</button>
      </div>`;
  } else {
    mount.innerHTML = `
      <div class="send-class">
        <label class="field">
          <span>Code de la classe</span>
          <input id="sendClassInput" placeholder="XXXX-XXXX" maxlength="9" autocomplete="off" spellcheck="false" />
        </label>
        <button type="button" class="button primary" id="sendToClassButton">Envoyer ma copie au professeur</button>
        <p class="hint" id="sendStatus" role="status" aria-live="polite">Le code est écrit au tableau par le professeur.</p>
      </div>`;
  }

  const send = $("#sendToClassButton");
  if (send) send.addEventListener("click", () => void sendCopyToClass());
  const input = $("#sendClassInput");
  if (input) {
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        void sendCopyToClass();
      }
    });
  }
  const reset = $("#resetClassButton");
  if (reset) {
    reset.addEventListener("click", () => {
      classCode = "";
      writeStoredValue(CLASS_CODE_KEY, "");
      renderSendBlock();
    });
  }
}

async function sendCopyToClass() {
  const status = $("#sendStatus");
  const input = $("#sendClassInput");
  const code = normalizeCode(input ? input.value : classCode);
  if (!isValidCode(code)) {
    if (status) status.textContent = "Le code doit ressembler à XXXX-XXXX.";
    return;
  }
  if (!exportStatus().blocking) {
    if (status) status.textContent = "Complète d'abord le dossier : questions, mécanismes, tri, carte.";
    return;
  }
  const button = $("#sendToClassButton");
  if (button) {
    button.disabled = true;
    button.textContent = "Envoi…";
  }
  try {
    const submission = buildSubmission();
    pendingSubmission = submission;
    await publishCopy(code, compactSubmission(submission));
    classCode = code;
    writeStoredValue(CLASS_CODE_KEY, classCode);
    state.sentAt = new Date().toISOString();
    saveNow();
    if (input) input.value = "";
    if (button) {
      button.disabled = false;
      button.textContent = "Renvoyer la copie";
    }
    if (status) {
      status.textContent = "Copie envoyée au professeur. Tu peux corriger et renvoyer : la copie sera remplacée.";
    }
    toast("Copie envoyée au professeur.");
  } catch (error) {
    if (button) {
      button.disabled = false;
      button.textContent = "Envoyer ma copie au professeur";
    }
    if (status) {
      status.textContent =
        error && error.status === 401
          ? "Envoi refusé. Vérifie le code de la classe."
          : "Envoi impossible. Vérifie le code et la connexion, puis réessaie.";
    }
    toast("Envoi impossible.");
  }
}

function bindCorrection() {
  const sendButton = $("#sendTeacherButton");
  if (sendButton) sendButton.addEventListener("click", () => void openSendDialog());

  const copyLink = $("#copySendLink");
  if (copyLink) {
    copyLink.addEventListener("click", async () => {
      const text = $("#sendLink").value;
      const ok = await copyTextToClipboard(text);
      toast(ok ? "Lien copié. Envoie-le au professeur." : "Copie impossible : sélectionne le lien et copie-le à la main.");
    });
  }
  const copyCode = $("#copySendCode");
  if (copyCode) {
    copyCode.addEventListener("click", async () => {
      const text = $("#sendCode").value;
      const ok = await copyTextToClipboard(text);
      toast(ok ? "Code copié." : "Copie impossible : sélectionne le code et copie-le à la main.");
    });
  }
  const download = $("#downloadCopy");
  if (download) {
    download.addEventListener("click", () => {
      if (!pendingSubmission) return;
      const classSlug = slugify(pendingSubmission.group.className || "binome");
      const blob = new Blob([JSON.stringify(pendingSubmission, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `copie-${classSlug}-${pendingSubmission.id}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast("Copie téléchargée.");
    });
  }
}

async function importBackup(file) {
  try {
    if (!file || file.size > 1000000) throw new Error("trop gros");
    const text = await file.text();
    const parsed = JSON.parse(text);
    if (!parsed || !parsed.map || !Array.isArray(parsed.map.nodes)) {
      throw new Error("format");
    }
    if (!window.confirm("Remplacer la progression actuelle par cette sauvegarde ?")) return;
    state = normalizeState(parsed);
    if (mapReady) setMapData(state.map);
    renderAll();
    saveNow();
    toast("Sauvegarde importée.");
  } catch (_) {
    toast("Fichier illisible : ce n'est pas une sauvegarde de cette activité.");
  }
}

async function resetActivity(confirmFirst = true) {
  if (confirmFirst && !window.confirm("Effacer la progression enregistrée et recommencer ?")) return;
  await clearState();
  state = defaultState();
  if (mapReady) setMapData(state.map);
  mapFittedVisible = false;
  selectedSortItem = null;
  renderAll();
  goToStep(0, false);
  saveNow();
  toast("Nouvelle activité commencée.");
}

function renderAll() {
  renderIdentity();
  renderBriefing();
  renderDossiers();
  renderMechanisms();
  renderSort();
  bindConclusion();
  renderChecklist();
  renderStep();
  renderGlossary();
  renderSources();
  initMapOnce();
  updateMapEmpty();
  const conclusion = $("#conclusionInput");
  if (conclusion && document.activeElement !== conclusion) conclusion.value = state.conclusion || "";
  updateConclusionCount();
  renderExportGate();
  applyTextOverrides();
}

function bindStatic() {
  bindIdentity();

  $$("[data-step-target]").forEach((button) => {
    button.addEventListener("click", () => goToStep(button.dataset.stepTarget));
  });

  $$("[data-open]").forEach((button) => {
    button.addEventListener("click", () => {
      const dialog = document.getElementById(button.dataset.open);
      if (dialog) dialog.showModal();
    });
  });

  $$("[data-close-dialog]").forEach((button) => {
    button.addEventListener("click", () => {
      const dialog = document.getElementById(button.dataset.closeDialog);
      if (dialog) dialog.close();
    });
  });

  $$(".modal").forEach((dialog) => {
    if (dialog.id === "resumeDialog") return;
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });
  });

  $("#backupButton").addEventListener("click", backup);
  $("#backupButton2").addEventListener("click", backup);
  $("#importButton").addEventListener("click", () => $("#importInput").click());
  $("#importInput").addEventListener("change", async (event) => {
    const file = event.target.files && event.target.files[0];
    if (file) await importBackup(file);
    event.target.value = "";
  });

  const teacherAccess = $("#teacherAccess");
  if (teacherAccess) teacherAccess.addEventListener("click", openTeacherDialog);
  const teacherSubmit = $("#teacherCodeSubmit");
  if (teacherSubmit) teacherSubmit.addEventListener("click", submitTeacherCode);
  const teacherInput = $("#teacherCodeInput");
  if (teacherInput) {
    teacherInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        submitTeacherCode();
      }
    });
  }

  const editButton = $("#editContentButton");
  if (editButton) editButton.addEventListener("click", () => setEditMode(!editMode));
  const editDone = $("#editDoneButton");
  if (editDone) editDone.addEventListener("click", () => setEditMode(false));
  document.addEventListener("click", handleEditClick, true);
  document.addEventListener("focusout", handleEditBlur);
  $("#newActivity").addEventListener("click", () => resetActivity(true));
  const previewButton = $("#previewButton");
  if (previewButton) previewButton.addEventListener("click", openPreview);
  $("#printButton").addEventListener("click", printCurrent);

  bindDossierDialog();
  bindMechanisms();
  bindSort();
  bindChecklist();
  bindMapToolbar();
  bindCorrection();

  if (CONTROL_MODE) {
    const sortCheck = $("#sortCheck");
    if (sortCheck) sortCheck.hidden = true;
    const conclusionHint = $("#conclusionHint");
    if (conclusionHint) conclusionHint.hidden = true;
  }

  document.addEventListener("keydown", (event) => {
    if (state.step === 3 && selectedSortItem && !isTyping()) {
      const index = ["1", "2", "3", "4"].indexOf(event.key);
      if (index >= 0) {
        event.preventDefault();
        placeSortItem(selectedSortItem, SORT_COLUMN_IDS[index]);
        return;
      }
      if (event.key === "Escape") {
        selectedSortItem = null;
        renderSort();
      }
    }
  });

  window.addEventListener("pagehide", () => {
    if (state) saveState(state);
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && state) saveState(state);
  });
}

async function init() {
  bindStatic();
  renderGlossary();

  applyTeacherMode();

  const startParams = new URLSearchParams(window.location.search);
  const profParam = startParams.get("prof");
  const editParam = startParams.get("edit");
  if (editParam) {
    /* Ouvert depuis le crayon d'une carte de Clio : mode édition des textes. */
    editAfterLogin = true;
    const clean = new URL(window.location.href);
    clean.searchParams.delete("edit");
    clean.searchParams.delete("prof");
    window.history.replaceState({}, "", clean.toString());
  } else if (profParam && !teacherMode) setTimeout(openTeacherDialog, 400);

  await new Promise((resolve) => {
    if (!window.EnqueteTexts) {
      resolve();
      return;
    }
    window.EnqueteTexts.load((loaded) => {
      textOverrides = loaded || {};
      loadSortExtras();
      applyTextOverrides();
      resolve();
    });
  });

  const params = new URLSearchParams(window.location.search);
  const copyParam = params.get("copie");
  if (copyParam) {
    /* Ancien lien de correction : la copie s'ouvre dans l'espace Correction de Clio. */
    window.location.replace(`${CLIO_CORRECTION_URL}/copie/${encodeURIComponent(copyParam)}`);
    return;
  }
  const classParam = params.get("classe");
  classCode = normalizeCode(classParam || readStoredValue(CLASS_CODE_KEY));
  if (classParam) {
    if (isValidCode(classCode)) {
      writeStoredValue(CLASS_CODE_KEY, classCode);
      const clean = new URL(window.location.href);
      clean.searchParams.delete("classe");
      window.history.replaceState({}, "", clean.toString());
    } else {
      classCode = "";
    }
  }

  const saved = await loadState();
  if (saved && hasActivity(saved)) {
    state = normalizeState(saved);
    renderAll();
    if (editAfterLogin) {
      openEditFromClio();
      return;
    }
    const meta = $("#resumeMeta");
    if (meta) {
      const date = saved.updatedAt ? new Date(saved.updatedAt).toLocaleString("fr-FR") : "date inconnue";
      const nodes = (saved.map && saved.map.nodes && saved.map.nodes.length) || 0;
      meta.textContent = `Dernière sauvegarde : ${date} · ${nodes} nœud(s) dans la carte.`;
    }
    $("#resumeButton").addEventListener("click", () => {
      $("#resumeDialog").close();
      toast("Travail repris.");
    });
    $("#restartButton").addEventListener("click", async () => {
      $("#resumeDialog").close();
      await resetActivity(false);
    });
    $("#resumeDialog").addEventListener("cancel", (event) => event.preventDefault());
    $("#resumeDialog").showModal();
  } else {
    state = defaultState();
    renderAll();
    setSaveStatus("Prêt.", "");
    if (editAfterLogin) openEditFromClio();
  }
}

init();
