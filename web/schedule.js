"use strict";

// Schedule builder page entry point.
//
// Owns the config bar (classes-per-term, day toggles, global min-gap,
// open-only, SCHEDULE button) and the selected-courses list (per-course
// padding override + pin control).
//
// State is driven by self-contained *plans*. A plan bundles a frozen stars
// list (CODE -> 1..5) with a schedule config. The live editable state lives in
// the working buffer (scheduleBuilderWorking in localStorage), so a refresh
// never loses edits, and named plans are saved/loaded/exported/imported via the
// same Save / Change / Export / Import bar the course browser uses for
// snapshots. The page is fully isolated from the course browser's live stars:
// it only reads courseStarSnapshots when seeding a brand-new plan.

import {
  escapeHtml,
  setBuildingNames,
  sanitizeStars,
  loadSnapshots,
  snapshotsByNewest,
  loadPlans,
  savePlans,
  loadActivePlanId,
  saveActivePlanId,
  loadWorkingPlan,
  saveWorkingPlan,
  newPlanId,
  plansByNewest,
  sanitizeScheduleConfig,
  planExportJson,
  parseImportedPlan,
  PLAN_VERSION,
} from "./selection.js";
import { openModal, closeModal, promptForName, initModal } from "./modal.js";
import { solveSchedule } from "./scheduler.js";
import { renderSchedule } from "./agenda.js";

const els = {
  status: document.getElementById("status"),
  config: document.getElementById("schedule-config"),
  classesPerTerm: document.getElementById("classes-per-term"),
  dayToggles: document.getElementById("day-toggles"),
  minGap: document.getElementById("min-gap"),
  openOnly: document.getElementById("open-only"),
  scheduleRun: document.getElementById("schedule-run"),
  travelCheck: document.getElementById("travel-check"),
  walkingSpeed: document.getElementById("walking-speed"),
  selectionSheetCopy: document.getElementById("selection-sheet-copy"),
  selectionSheetBody: document.getElementById("selection-sheet-body"),
  selectedList: document.getElementById("selected-list"),
  selectedEmpty: document.getElementById("selected-empty"),
  selectedCount: document.getElementById("selected-count"),
  planGate: document.getElementById("plan-gate"),
  planGateSeed: document.getElementById("plan-gate-seed"),
  planName: document.getElementById("plan-name"),
  planDirty: document.getElementById("plan-dirty"),
  planSave: document.getElementById("plan-save"),
  planChange: document.getElementById("plan-change"),
  planExport: document.getElementById("plan-export"),
  planImport: document.getElementById("plan-import"),
  modalBody: document.getElementById("modal-body"),
};

let TERMS = [];
let COURSES = [];
// Map of building code -> { lat, lng } for travel-time checks. Populated from
// /api/locations on init; empty until then (travel lines simply don't draw).
let LOCATIONS = new Map();
// Toggled by the "Show travel times" checkbox; threads through to the agenda so it
// can draw red connectors between back-to-back classes that are too far apart.
let showTravel = false;

// --- in-memory plan state -------------------------------------------------
//
// These are sourced from the working buffer (not the course browser's live
// stars) and round-tripped back to localStorage on every edit.

// Frozen stars for this plan: Map of CODE -> 1..5.
let stars = new Map();
// Map of CODE -> { padding: number|null, pin: "auto"|<term.key> }.
let perCourse = {};
// Display name of where the current stars came from (a snapshot or plan name).
let sourceName = "";
// Id of the loaded named plan, or null when the working buffer is unsaved.
let activePlanId = null;
// True until a plan/working buffer is seeded; blocks the config + selected list.
let gated = false;
// Latest solve outcome used to decorate the selected list:
// { placed: Map<code, termKey>, unplaced: Map<code, reason> } or null before a
// solve / after any edit that would invalidate it.
let placement = null;

// --- config constants -----------------------------------------------------

const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday"];
const DEFAULT_SCHEDULE = {
  classesPerTerm: 5,
  days: [...WEEKDAYS],
  minGap: 0,
  openOnly: false,
  perCourse: {},
};
const PIN_AUTO = "auto";
// Default walking pace (meters per hour) for the travel-time check; the user
// can override it via the walking-speed input.
const DEFAULT_WALKING_SPEED = 5000;

let workingSaveTimer = null;

// --- data loading ---------------------------------------------------------

async function loadCourses() {
  const res = await fetch("/api/courses");
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Failed to load courses (${res.status})`);
  }
  return res.json();
}

// Loads building coordinates into a Map(code -> { lat, lng }). Travel-time
// warnings are a non-essential overlay, so a failure here just yields an empty
// map (no lines drawn) rather than blocking the whole page.
async function loadLocations() {
  try {
    const res = await fetch("/api/locations");
    if (!res.ok) return new Map();
    const data = await res.json();
    setBuildingNames(data.locations || []);
    const map = new Map();
    for (const loc of data.locations || []) {
      const code = String(loc.code ?? "").trim();
      const lat = Number(loc.latitude);
      const lng = Number(loc.longitude);
      if (!code || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
      map.set(code, { lat, lng });
    }
    return map;
  } catch {
    return new Map();
  }
}

function setStatus(text) {
  if (els.status) els.status.textContent = text;
}

// --- per-course normalize -------------------------------------------------

function validPinValues() {
  return new Set([PIN_AUTO, ...TERMS.map((t) => t.key)]);
}

function normalizePerCourse(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  const pins = validPinValues();
  for (const [code, value] of Object.entries(raw)) {
    if (typeof code !== "string" || !code.trim()) continue;
    const entry = value && typeof value === "object" ? value : {};
    const paddingNum = Number(entry.padding);
    const padding = Number.isFinite(paddingNum) ? paddingNum : null;
    const pin = pins.has(entry.pin) ? entry.pin : PIN_AUTO;
    if (padding === null && pin === PIN_AUTO) continue; // skip no-op overrides
    out[code] = { padding, pin };
  }
  return out;
}

// --- config bar helpers ---------------------------------------------------

function clampClassesPerTerm(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return DEFAULT_SCHEDULE.classesPerTerm;
  return Math.min(10, Math.max(0, n));
}

function parseMinGap(value) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? n : DEFAULT_SCHEDULE.minGap;
}

function parseWalkingSpeed(value) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_WALKING_SPEED;
}

function dayCheckboxes() {
  return [...els.dayToggles.querySelectorAll('input[type="checkbox"]')];
}

function selectedDays() {
  return dayCheckboxes()
    .filter((el) => el.checked)
    .map((el) => el.value)
    .filter((d) => WEEKDAYS.includes(d));
}

// Reads the live config bar + per-course state into a persistable config.
function currentConfig() {
  return {
    classesPerTerm: clampClassesPerTerm(els.classesPerTerm.value),
    days: selectedDays(),
    minGap: parseMinGap(els.minGap.value),
    openOnly: els.openOnly.checked,
    perCourse: normalizePerCourse(perCourse),
  };
}

function applyConfig(config) {
  const cfg = sanitizeScheduleConfig(config);
  els.classesPerTerm.value = String(cfg.classesPerTerm);
  els.minGap.value = String(cfg.minGap);
  els.openOnly.checked = cfg.openOnly;
  const daySet = new Set(cfg.days);
  for (const cb of dayCheckboxes()) cb.checked = daySet.has(cb.value);
  perCourse = normalizePerCourse(cfg.perCourse);
}

// Full config object for the solver/agenda to consume.
function gatherScheduleConfig() {
  const cfg = currentConfig();
  return {
    ...cfg,
    terms: TERMS,
    courses: COURSES,
    stars: Object.fromEntries(stars),
    locations: LOCATIONS,
    showTravel,
    walkingSpeed: parseWalkingSpeed(els.walkingSpeed?.value),
  };
}

// --- working buffer persistence -------------------------------------------

function currentWorking() {
  return {
    stars: Object.fromEntries(stars),
    config: currentConfig(),
    sourceName,
  };
}

function persistWorking() {
  if (gated) return;
  saveWorkingPlan(currentWorking());
}

function flushWorkingSave() {
  clearTimeout(workingSaveTimer);
  workingSaveTimer = null;
  persistWorking();
}

function queueWorkingSave() {
  clearTimeout(workingSaveTimer);
  workingSaveTimer = setTimeout(persistWorking, 250);
}

// Called after any edit: persist (debounced) and refresh the dirty indicator.
function markChanged() {
  queueWorkingSave();
  updatePlanBar();
}

function setActivePlanId(id) {
  activePlanId = id;
  saveActivePlanId(id);
}

// --- plan lifecycle -------------------------------------------------------

// Builds a named plan from the current in-memory stars + config, saves it, and
// makes it the active plan.
function createPlan(name) {
  const id = newPlanId();
  const plans = loadPlans();
  plans[id] = {
    version: PLAN_VERSION,
    id,
    name,
    createdAt: new Date().toISOString(),
    stars: sanitizeStars(Object.fromEntries(stars)),
    config: sanitizeScheduleConfig(currentConfig()),
  };
  savePlans(plans);
  setActivePlanId(id);
  updatePlanBar();
  return id;
}

function loadPlan(id) {
  const plan = loadPlans()[id];
  if (!plan) return;
  placement = null;
  stars = new Map(Object.entries(sanitizeStars(plan.stars)));
  applyConfig(plan.config);
  sourceName = plan.name;
  setActivePlanId(id);
  ungate();
  persistWorking();
  renderSelected();
  updatePlanBar();
}

function deletePlan(id) {
  const plans = loadPlans();
  delete plans[id];
  savePlans(plans);
  // Keep the working buffer; just drop the saved-plan link if it was active.
  if (activePlanId === id) setActivePlanId(null);
  updatePlanBar();
}

// Seeds a brand-new (unsaved) working buffer from a course-browser snapshot:
// its frozen stars plus the default schedule config.
function seedFromSnapshot(snapshotId) {
  const snap = loadSnapshots()[snapshotId];
  if (!snap) return;
  placement = null;
  stars = new Map(Object.entries(sanitizeStars(snap.stars)));
  applyConfig(DEFAULT_SCHEDULE);
  sourceName = snap.name || "";
  setActivePlanId(null);
  ungate();
  persistWorking();
  renderSelected();
  updatePlanBar();
}

// Imports an externally provided (already validated) plan: load it into memory,
// save it as a named plan, and activate it.
function importPlan(name, starsObject, config) {
  placement = null;
  stars = new Map(Object.entries(sanitizeStars(starsObject)));
  applyConfig(config);
  sourceName = name;
  ungate();
  createPlan(name);
  persistWorking();
  renderSelected();
}

// True when the working buffer differs from the active saved plan (or when a
// working buffer exists with no saved plan to compare against).
function isPlanDirty() {
  if (gated) return false;
  const active = activePlanId ? loadPlans()[activePlanId] : null;
  const curStars = sanitizeStars(Object.fromEntries(stars));
  const curConfig = sanitizeScheduleConfig(currentConfig());
  if (!active) return Object.keys(curStars).length > 0;
  if (!starsEqual(curStars, sanitizeStars(active.stars))) return true;
  return !configEqual(curConfig, sanitizeScheduleConfig(active.config));
}

function starsEqual(a, b) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function configEqual(a, b) {
  if (a.classesPerTerm !== b.classesPerTerm) return false;
  if (a.minGap !== b.minGap) return false;
  if (a.openOnly !== b.openOnly) return false;
  if (a.days.join(",") !== b.days.join(",")) return false;
  return perCourseEqual(a.perCourse, b.perCourse);
}

function perCourseEqual(a, b) {
  const an = normalizePerCourse(a);
  const bn = normalizePerCourse(b);
  const keys = new Set([...Object.keys(an), ...Object.keys(bn)]);
  for (const key of keys) {
    const ea = an[key];
    const eb = bn[key];
    if (!ea || !eb) return false;
    if (ea.padding !== eb.padding || ea.pin !== eb.pin) return false;
  }
  return true;
}

function updatePlanBar() {
  if (els.planName) {
    const active = activePlanId ? loadPlans()[activePlanId] : null;
    els.planName.textContent = active ? active.name : "None";
  }
  if (els.planDirty) els.planDirty.hidden = !isPlanDirty();
}

// --- gate (no working buffer yet) -----------------------------------------

function gate() {
  gated = true;
  if (els.planGate) els.planGate.hidden = false;
  if (els.selectedEmpty) els.selectedEmpty.hidden = true;
  if (els.selectedList) els.selectedList.innerHTML = "";
  if (els.selectedCount) els.selectedCount.textContent = "";
  if (els.scheduleRun) els.scheduleRun.disabled = true;
  setStatus("Load a course browser snapshot to begin.");
}

function ungate() {
  gated = false;
  if (els.planGate) els.planGate.hidden = true;
  if (els.scheduleRun) els.scheduleRun.disabled = false;
}

// --- selected courses list ------------------------------------------------

function starredCourses() {
  return COURSES.map((c) => ({ course: c, rating: Number(stars.get(c.course_code) || 0) }))
    .filter((row) => row.rating > 0)
    .sort((a, b) => b.rating - a.rating || a.course.course_code.localeCompare(b.course.course_code));
}

function termAvailability(course) {
  return TERMS.map((t) => {
    const offered = (course.sections[t.key] || []).length > 0;
    return `<span class="term-badge ${offered ? "is-offered" : "is-missing"}" title="${escapeHtml(t.label)}">${escapeHtml(t.label)}</span>`;
  }).join("");
}

function pinSelectHtml(code) {
  const current = perCourse[code]?.pin || PIN_AUTO;
  const options = [
    `<option value="${PIN_AUTO}"${current === PIN_AUTO ? " selected" : ""}>Auto</option>`,
    ...TERMS.map(
      (t) =>
        `<option value="${escapeHtml(t.key)}"${current === t.key ? " selected" : ""}>${escapeHtml(t.label)}</option>`
    ),
  ].join("");
  return `<select class="sel-pin" data-code="${escapeHtml(code)}" title="Pin this course to a term">${options}</select>`;
}

function paddingInputHtml(code) {
  const padding = perCourse[code]?.padding;
  const value = padding === null || padding === undefined ? "" : String(padding);
  return `<input type="number" class="sel-padding" data-code="${escapeHtml(code)}" step="5" value="${escapeHtml(value)}" placeholder="global" title="Padding minutes (blank = global min gap)" />`;
}

// Editable star control for the selected list, mirroring the course browser's
// dropdown. Choosing 0 (the dash) drops the course from the plan.
function starSelectHtml(code, rating) {
  const current = Number(rating) || 0;
  const opts = [0, 1, 2, 3, 4, 5]
    .map(
      (n) =>
        `<option value="${n}"${n === current ? " selected" : ""}>${n === 0 ? "\u2014" : "\u2605".repeat(n)}</option>`
    )
    .join("");
  return `<select class="star-select sel-star${current > 0 ? " is-starred" : ""}" data-code="${escapeHtml(code)}" title="Rate this course (0 removes it)">${opts}</select>`;
}

function termLabel(termKey) {
  const term = TERMS.find((t) => t.key === termKey);
  return term ? term.label : "";
}

// Derives a placed/unplaced lookup from a solver result so the selected list
// can show each starred course's outcome inline.
function placementFromResult(result) {
  const placed = new Map();
  for (const key of Object.keys(result.byTerm || {})) {
    for (const p of result.byTerm[key] || []) {
      if (p.code) placed.set(p.code, p.termKey || key);
    }
  }
  const unplaced = new Map();
  for (const u of result.unplaced || []) {
    unplaced.set(u.code, u.reason || "Unplaced");
  }
  return { placed, unplaced };
}

// Forgets the last solve and strips placement decorations from the live rows
// without re-rendering (which would steal focus from a padding input mid-edit).
function clearPlacement() {
  if (!placement) return;
  placement = null;
  for (const row of els.selectedList.querySelectorAll(".selected-row")) {
    row.classList.remove("is-placed", "is-unplaced");
    const status = row.querySelector(".sel-status");
    if (status) status.remove();
  }
}

// Inline placement badge for a row: green "Placed" once solved, or the unplaced
// reason. Empty before the first solve.
function statusHtml(code) {
  if (!placement) return "";
  if (placement.placed.has(code)) {
    const label = termLabel(placement.placed.get(code));
    const text = label ? `Placed \u00b7 ${label}` : "Placed";
    return `<span class="sel-status sel-status-placed">${escapeHtml(text)}</span>`;
  }
  if (placement.unplaced.has(code)) {
    return `<span class="sel-status sel-status-unplaced">${escapeHtml(placement.unplaced.get(code))}</span>`;
  }
  return "";
}

function rowStateClass(code) {
  if (!placement) return "";
  if (placement.placed.has(code)) return " is-placed";
  if (placement.unplaced.has(code)) return " is-unplaced";
  return "";
}

function selectedRowHtml({ course, rating }) {
  const code = course.course_code;
  return `
    <div class="selected-row${rowStateClass(code)}" data-code="${escapeHtml(code)}">
      <div class="sel-main">
        ${starSelectHtml(code, rating)}
        <span class="sel-code">${escapeHtml(code)}</span>
        <span class="sel-name">${escapeHtml(course.course_name || "")}</span>
      </div>
      ${statusHtml(code)}
      <div class="sel-terms">${termAvailability(course)}</div>
      <label class="sel-control">
        <span>Pad</span>
        ${paddingInputHtml(code)}
      </label>
      <label class="sel-control">
        <span>Pin</span>
        ${pinSelectHtml(code)}
      </label>
    </div>`;
}

function renderSelected() {
  if (gated) return;
  const rows = starredCourses();

  if (els.selectedCount) {
    els.selectedCount.textContent = rows.length ? `${rows.length} starred` : "";
  }
  if (els.selectedEmpty) els.selectedEmpty.hidden = rows.length > 0;
  els.selectedList.innerHTML = rows.map(selectedRowHtml).join("");

  // Drop overrides for courses that are no longer starred so persisted state
  // doesn't accumulate stale entries.
  const liveCodes = new Set(rows.map((r) => r.course.course_code));
  let pruned = false;
  for (const code of Object.keys(perCourse)) {
    if (!liveCodes.has(code)) {
      delete perCourse[code];
      pruned = true;
    }
  }
  if (pruned) markChanged();

  setStatus(
    rows.length
      ? `${rows.length} starred course${rows.length === 1 ? "" : "s"} ready to schedule.`
      : "No starred courses in this plan yet."
  );
}

// Updates this plan's star rating for a course (0 removes it), invalidating the
// last solve and persisting the change. Re-rendering is left to the caller.
function setStar(code, rating) {
  clearPlacement();
  const value = Math.min(5, Math.max(0, Math.round(Number(rating) || 0)));
  if (value > 0) {
    stars.set(code, value);
  } else {
    stars.delete(code);
  }
  markChanged();
}

function setPerCourse(code, patch) {
  clearPlacement();
  const current = perCourse[code] || { padding: null, pin: PIN_AUTO };
  const next = { ...current, ...patch };
  if ((next.padding === null || next.padding === undefined) && next.pin === PIN_AUTO) {
    delete perCourse[code];
  } else {
    perCourse[code] = { padding: next.padding ?? null, pin: next.pin || PIN_AUTO };
  }
  markChanged();
}

// --- solve + render -------------------------------------------------------

function runSchedule() {
  if (gated) return;
  flushWorkingSave();
  const config = gatherScheduleConfig();

  if (!Object.keys(config.stars).length) {
    placement = null;
    setStatus("No starred courses in this plan yet.");
    renderSchedule({ byTerm: {}, unplaced: [], terms: config.terms.map((t) => t.key), capacity: config.classesPerTerm }, config, { onPinCourse });
    return;
  }

  let result;
  try {
    result = solveSchedule(config);
  } catch (err) {
    console.error("Scheduling failed:", err);
    setStatus("Scheduling failed. See console for details.");
    return;
  }

  renderSchedule(result, config, { onPinCourse });
  placement = placementFromResult(result);
  renderSelected();

  const placed = config.terms.reduce(
    (n, t) => n + (result.byTerm?.[t.key]?.length || 0),
    0
  );
  const unplaced = result.unplaced ? result.unplaced.length : 0;
  setStatus(
    `Scheduled ${placed} class${placed === 1 ? "" : "es"} across ${config.terms.length} term${
      config.terms.length === 1 ? "" : "s"
    }${unplaced ? `, ${unplaced} unplaced` : ""}.`
  );
}

// Invoked when the user clicks a class block in the agenda. Clicking a ghost
// (swap-suggestion) chip or an unpinned placed class pins it to that term;
// clicking an already-pinned class unpins it. Either way we re-solve so the
// requested swap takes effect immediately.
function onPinCourse(code, termKey) {
  if (gated || !code) return;
  const pins = validPinValues();
  const term = TERMS.find((t) => t.key === termKey);
  const alreadyPinnedHere = perCourse[code]?.pin === termKey;

  let nextPin;
  let message;
  if (alreadyPinnedHere) {
    nextPin = PIN_AUTO;
    message = `${code} is pinned to ${term ? term.label : termKey}. Unpin it?`;
  } else {
    if (!term || !pins.has(termKey)) return;
    nextPin = termKey;
    message = `Pin ${code} to ${term.label}? The schedule will regenerate and swap out any conflicting class.`;
  }

  if (!window.confirm(message)) return;

  setPerCourse(code, { pin: nextPin });
  renderSelected();
  runSchedule();
}

// --- plan dialogs ---------------------------------------------------------

function openSavePlanDialog() {
  const active = activePlanId ? loadPlans()[activePlanId] : null;
  promptForName({
    title: "Save plan",
    label: "Name this plan",
    initial: active ? active.name : sourceName,
    confirmLabel: "Save",
    onConfirm: (name, close) => {
      createPlan(name);
      close();
    },
  });
}

function openChangePlanDialog() {
  const list = plansByNewest(loadPlans());
  const listHtml = list.length
    ? `<ul class="snapshot-list">${list
        .map((plan) => {
          const count = Object.keys(sanitizeStars(plan.stars)).length;
          const isActive = plan.id === activePlanId;
          return `
            <li class="snapshot-item${isActive ? " is-active" : ""}" data-id="${escapeHtml(plan.id)}">
              <div class="snapshot-meta">
                <span class="snapshot-item-name">${escapeHtml(plan.name)}</span>
                <span class="snapshot-item-info">${count} starred${isActive ? " \u00b7 current" : ""}</span>
              </div>
              <div class="snapshot-item-actions">
                <button type="button" class="plan-load" data-id="${escapeHtml(plan.id)}">Load</button>
                <button type="button" class="plan-delete" data-id="${escapeHtml(plan.id)}" title="Delete plan">Delete</button>
              </div>
            </li>`;
        })
        .join("")}</ul>`
    : `<p class="modal-empty">No plans saved yet. Use "Save" to create one.</p>`;

  openModal({
    title: "Change plan",
    bodyHtml: `
      ${listHtml}
      <div style="margin-top: 12px;">
        <button type="button" id="plan-seed-new">New from course browser snapshot</button>
      </div>`,
    actions: [{ label: "Close", onClick: ({ close }) => close() }],
    onOpen: () => {
      els.modalBody.querySelectorAll(".plan-load").forEach((btn) => {
        btn.addEventListener("click", () => {
          loadPlan(btn.dataset.id);
          closeModal();
        });
      });
      els.modalBody.querySelectorAll(".plan-delete").forEach((btn) => {
        btn.addEventListener("click", () => {
          deletePlan(btn.dataset.id);
          openChangePlanDialog();
        });
      });
      const seedBtn = document.getElementById("plan-seed-new");
      if (seedBtn) seedBtn.addEventListener("click", openSeedDialog);
    },
  });
}

function openSeedDialog() {
  const list = snapshotsByNewest(loadSnapshots());
  const bodyHtml = list.length
    ? `<p class="modal-hint">Seed a new plan from a course browser snapshot's stars.</p>
       <ul class="snapshot-list">${list
         .map((snap) => {
           const count = Object.keys(sanitizeStars(snap.stars)).length;
           return `
             <li class="snapshot-item" data-id="${escapeHtml(snap.id)}">
               <div class="snapshot-meta">
                 <span class="snapshot-item-name">${escapeHtml(snap.name)}</span>
                 <span class="snapshot-item-info">${count} starred</span>
               </div>
               <div class="snapshot-item-actions">
                 <button type="button" class="snap-seed" data-id="${escapeHtml(snap.id)}">Use</button>
               </div>
             </li>`;
         })
         .join("")}</ul>`
    : `<p class="modal-empty">No course browser snapshots yet. Create one in the <a href="index.html">course browser</a> first.</p>`;

  openModal({
    title: "New from snapshot",
    bodyHtml,
    actions: [{ label: "Close", onClick: ({ close }) => close() }],
    onOpen: () => {
      els.modalBody.querySelectorAll(".snap-seed").forEach((btn) => {
        btn.addEventListener("click", () => {
          seedFromSnapshot(btn.dataset.id);
          closeModal();
        });
      });
    },
  });
}

function openExportPlanDialog() {
  const active = activePlanId ? loadPlans()[activePlanId] : null;
  const plan = active || {
    name: sourceName ? `Plan (from ${sourceName})` : "Current plan",
    createdAt: new Date().toISOString(),
    stars: Object.fromEntries(stars),
    config: currentConfig(),
  };
  const json = planExportJson(plan);

  openModal({
    title: `Export: ${plan.name}`,
    bodyHtml: `
      <p class="modal-hint">Copy this JSON to back up or share the plan.</p>
      <textarea class="modal-textarea" id="modal-export-text" readonly>${escapeHtml(json)}</textarea>`,
    actions: [
      {
        label: "Copy",
        onClick: () => {
          const ta = document.getElementById("modal-export-text");
          ta.select();
          navigator.clipboard?.writeText(ta.value).catch(() => {
            document.execCommand("copy");
          });
        },
      },
      { label: "Close", primary: true, onClick: ({ close }) => close() },
    ],
    onOpen: () => {
      const ta = document.getElementById("modal-export-text");
      ta.focus();
      ta.select();
    },
  });
}

function openImportPlanDialog() {
  openModal({
    title: "Import plan",
    bodyHtml: `
      <p class="modal-hint">Paste exported plan JSON below.</p>
      <textarea class="modal-textarea" id="modal-import-text" placeholder='{ "stars": { "CSC110": 5 }, "config": { } }'></textarea>
      <p class="modal-error" id="modal-import-error" hidden></p>`,
    actions: [
      { label: "Cancel", onClick: ({ close }) => close() },
      {
        label: "Continue",
        primary: true,
        onClick: () => {
          const ta = document.getElementById("modal-import-text");
          const errorEl = document.getElementById("modal-import-error");
          let result;
          try {
            result = parseImportedPlan(ta.value);
          } catch (err) {
            errorEl.textContent = err.message;
            errorEl.hidden = false;
            return;
          }
          promptForName({
            title: "Name imported plan",
            label: "Save as",
            initial: result.name,
            confirmLabel: "Import",
            onConfirm: (name, close) => {
              importPlan(name, result.stars, result.config);
              close();
            },
          });
        },
      },
    ],
    onOpen: () => {
      document.getElementById("modal-import-text").focus();
    },
  });
}

// --- events ---------------------------------------------------------------

function wireEvents() {
  const onConfigEdit = () => {
    clearPlacement();
    markChanged();
  };
  const configInputs = [els.classesPerTerm, els.minGap, els.openOnly, ...dayCheckboxes()];
  for (const el of configInputs) {
    el.addEventListener("change", onConfigEdit);
  }
  els.classesPerTerm.addEventListener("input", onConfigEdit);
  els.minGap.addEventListener("input", onConfigEdit);

  els.selectedList.addEventListener("input", (e) => {
    const padInput = e.target.closest(".sel-padding");
    if (!padInput) return;
    const raw = padInput.value.trim();
    const padding = raw === "" ? null : parseMinGap(raw);
    setPerCourse(padInput.dataset.code, { padding });
  });

  els.selectedList.addEventListener("change", (e) => {
    const starSelect = e.target.closest(".sel-star");
    if (starSelect) {
      setStar(starSelect.dataset.code, starSelect.value);
      renderSelected();
      return;
    }
    const pinSelect = e.target.closest(".sel-pin");
    if (!pinSelect) return;
    const pins = validPinValues();
    const pin = pins.has(pinSelect.value) ? pinSelect.value : PIN_AUTO;
    setPerCourse(pinSelect.dataset.code, { pin });
  });

  els.scheduleRun.addEventListener("click", runSchedule);

  if (els.travelCheck) {
    els.travelCheck.addEventListener("change", () => {
      showTravel = els.travelCheck.checked;
      runSchedule();
    });
  }

  if (els.walkingSpeed) {
    const onWalkingSpeedEdit = () => {
      if (showTravel) runSchedule();
    };
    els.walkingSpeed.addEventListener("input", onWalkingSpeedEdit);
    els.walkingSpeed.addEventListener("change", onWalkingSpeedEdit);
  }

  if (els.selectionSheetCopy) {
    els.selectionSheetCopy.addEventListener("click", () => {
      const text = els.selectionSheetBody?.textContent || "";
      if (!text.trim()) return;
      const done = () => {
        const btn = els.selectionSheetCopy;
        const original = btn.textContent;
        btn.textContent = "Copied";
        setTimeout(() => {
          btn.textContent = original;
        }, 1200);
      };
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(text).then(done).catch(() => {});
      }
    });
  }

  els.planSave.addEventListener("click", openSavePlanDialog);
  els.planChange.addEventListener("click", openChangePlanDialog);
  els.planExport.addEventListener("click", openExportPlanDialog);
  els.planImport.addEventListener("click", openImportPlanDialog);
  if (els.planGateSeed) els.planGateSeed.addEventListener("click", openSeedDialog);

  initModal();

  window.addEventListener("beforeunload", flushWorkingSave);
}

async function init() {
  setStatus("Loading...");
  try {
    const [data, locations] = await Promise.all([loadCourses(), loadLocations()]);
    TERMS = data.terms || [];
    COURSES = data.courses || [];
    LOCATIONS = locations;

    const working = loadWorkingPlan();
    if (working) {
      stars = new Map(Object.entries(working.stars));
      applyConfig(working.config);
      sourceName = working.sourceName || "";
      activePlanId = loadActivePlanId();
    } else {
      applyConfig(DEFAULT_SCHEDULE);
      activePlanId = null;
    }

    wireEvents();

    if (working) {
      ungate();
      renderSelected();
    } else {
      gate();
    }
    updatePlanBar();
  } catch (err) {
    setStatus(err.message || "Failed to load courses.");
  }
}

init();
