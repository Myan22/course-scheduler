"use strict";

// Shared helpers used by both the course browser (web/app.js) and the schedule
// builder (web/schedule.js). Keeping the star/snapshot persistence and the
// course/meeting formatting in one place avoids the two pages drifting apart.
//
// These functions are deliberately stateless: callers own their live `stars`
// Map / `snapshots` object and pass them in. This keeps the module easy to
// reuse from a page that only needs to *read* the selection.

// --- building names -------------------------------------------------------
//
// Banner only exposes a numeric building code per meeting (e.g. "219") with no
// usable description, so we need a code -> name lookup to label locations. The
// names live in the curated locations.json (served as /api/locations); each
// page seeds this map during init via setBuildingNames(). It stays empty until
// then, in which case locationOf() falls back to "Building <code>".
const BUILDING_NAMES_BY_CODE = new Map();

// Seeds the code -> name lookup from a locations list (the `locations` array of
// /api/locations). Safe to call repeatedly; later names win.
export function setBuildingNames(locations) {
  for (const loc of locations || []) {
    const code = String(loc?.code ?? "").trim();
    const name = String(loc?.name ?? "").trim();
    if (code && name) BUILDING_NAMES_BY_CODE.set(code, name);
  }
}

// --- starred courses (persisted in localStorage) --------------------------

export const STAR_KEY = "starredCourses";

// Reads the persisted stars into a fresh Map of CODE -> 1..5.
export function loadStars() {
  try {
    return new Map(Object.entries(JSON.parse(localStorage.getItem(STAR_KEY) || "{}")));
  } catch {
    return new Map();
  }
}

// Persists a stars Map (or any iterable of [code, value] entries).
export function saveStars(stars) {
  localStorage.setItem(STAR_KEY, JSON.stringify(Object.fromEntries(stars)));
}

// Keep only valid "CODE -> 1..5" entries from an arbitrary stars-like object.
export function sanitizeStars(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [code, value] of Object.entries(raw)) {
    if (typeof code !== "string" || !code.trim()) continue;
    const n = Math.round(Number(value));
    if (Number.isFinite(n) && n >= 1 && n <= 5) out[code] = n;
  }
  return out;
}

// --- snapshots (named copies of stars, persisted in localStorage) ---------

export const SNAPSHOTS_KEY = "courseStarSnapshots";
export const ACTIVE_SNAPSHOT_KEY = "activeCourseStarSnapshot";
export const SNAPSHOT_VERSION = 1;

export function loadSnapshots() {
  try {
    const raw = JSON.parse(localStorage.getItem(SNAPSHOTS_KEY) || "{}");
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

export function saveSnapshots(snapshots) {
  localStorage.setItem(SNAPSHOTS_KEY, JSON.stringify(snapshots));
}

export function loadActiveSnapshotId() {
  return localStorage.getItem(ACTIVE_SNAPSHOT_KEY) || null;
}

export function saveActiveSnapshotId(id) {
  if (id) localStorage.setItem(ACTIVE_SNAPSHOT_KEY, id);
  else localStorage.removeItem(ACTIVE_SNAPSHOT_KEY);
}

export function newSnapshotId() {
  return `snap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function snapshotsByNewest(snapshots) {
  return Object.values(snapshots).sort((a, b) =>
    String(b.createdAt || "").localeCompare(String(a.createdAt || ""))
  );
}

export function snapshotExportJson(snap) {
  return JSON.stringify(
    {
      version: SNAPSHOT_VERSION,
      name: snap.name,
      createdAt: snap.createdAt,
      stars: sanitizeStars(snap.stars),
    },
    null,
    2
  );
}

// Parses pasted JSON, returning { stars, name } or throwing a friendly error.
export function parseImportedSnapshot(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("That is not valid JSON.");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Expected a JSON object.");
  }
  if (!parsed.stars || typeof parsed.stars !== "object") {
    throw new Error('Missing a "stars" object.');
  }
  const cleaned = sanitizeStars(parsed.stars);
  if (!Object.keys(cleaned).length) {
    throw new Error("No valid starred courses found.");
  }
  return { stars: cleaned, name: typeof parsed.name === "string" ? parsed.name : "" };
}

// --- schedule builder plans ------------------------------------------------
//
// A plan bundles a frozen stars list (CODE -> 1..5) with a schedule config so
// the schedule builder can run independently of the course browser's live
// stars. Plans, the active plan id, and the live working buffer all live in
// localStorage, mirroring the snapshot flow above.

export const PLANS_KEY = "scheduleBuilderPlans";
export const ACTIVE_PLAN_KEY = "activeScheduleBuilderPlan";
export const WORKING_KEY = "scheduleBuilderWorking";
export const PLAN_VERSION = 1;

const WEEKDAY_KEYS = ["monday", "tuesday", "wednesday", "thursday", "friday"];

export function loadPlans() {
  try {
    const raw = JSON.parse(localStorage.getItem(PLANS_KEY) || "{}");
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

export function savePlans(plans) {
  localStorage.setItem(PLANS_KEY, JSON.stringify(plans));
}

export function loadActivePlanId() {
  return localStorage.getItem(ACTIVE_PLAN_KEY) || null;
}

export function saveActivePlanId(id) {
  if (id) localStorage.setItem(ACTIVE_PLAN_KEY, id);
  else localStorage.removeItem(ACTIVE_PLAN_KEY);
}

// The working buffer is the live, per-tab editable state ({ stars, config,
// sourceName }) so a refresh never loses in-progress edits. Returns null when
// nothing has been seeded yet.
export function loadWorkingPlan() {
  try {
    const raw = JSON.parse(localStorage.getItem(WORKING_KEY) || "null");
    if (!raw || typeof raw !== "object") return null;
    return {
      stars: sanitizeStars(raw.stars),
      config: sanitizeScheduleConfig(raw.config),
      sourceName: typeof raw.sourceName === "string" ? raw.sourceName : "",
    };
  } catch {
    return null;
  }
}

export function saveWorkingPlan(working) {
  if (!working) {
    localStorage.removeItem(WORKING_KEY);
    return;
  }
  localStorage.setItem(
    WORKING_KEY,
    JSON.stringify({
      stars: sanitizeStars(working.stars),
      config: sanitizeScheduleConfig(working.config),
      sourceName: typeof working.sourceName === "string" ? working.sourceName : "",
    })
  );
}

export function newPlanId() {
  return `plan_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function plansByNewest(plans) {
  return Object.values(plans).sort((a, b) =>
    String(b.createdAt || "").localeCompare(String(a.createdAt || ""))
  );
}

// Lenient config sanitizer. Clamps classesPerTerm to 0-10, keeps `days` as an
// array of weekday keys, coerces minGap to a number, openOnly to a boolean, and
// passes `perCourse` through as an object. Term-aware pin validation stays in
// schedule.js where the term keys are known.
export function sanitizeScheduleConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const classesNum = Math.round(Number(cfg.classesPerTerm));
  const classesPerTerm =
    Number.isFinite(classesNum) ? Math.min(10, Math.max(0, classesNum)) : 5;
  const days = Array.isArray(cfg.days)
    ? WEEKDAY_KEYS.filter((d) => cfg.days.includes(d))
    : [...WEEKDAY_KEYS];
  const minGapNum = Math.round(Number(cfg.minGap));
  const minGap = Number.isFinite(minGapNum) ? minGapNum : 0;
  const perCourse =
    cfg.perCourse && typeof cfg.perCourse === "object" ? cfg.perCourse : {};
  return {
    classesPerTerm,
    days,
    minGap,
    openOnly: Boolean(cfg.openOnly),
    perCourse,
  };
}

export function planExportJson(plan) {
  return JSON.stringify(
    {
      version: PLAN_VERSION,
      name: plan.name,
      createdAt: plan.createdAt,
      stars: sanitizeStars(plan.stars),
      config: sanitizeScheduleConfig(plan.config),
    },
    null,
    2
  );
}

// Parses pasted plan JSON, returning { stars, config, name } or throwing a
// friendly error (mirrors parseImportedSnapshot).
export function parseImportedPlan(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("That is not valid JSON.");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Expected a JSON object.");
  }
  if (!parsed.stars || typeof parsed.stars !== "object") {
    throw new Error('Missing a "stars" object.');
  }
  const stars = sanitizeStars(parsed.stars);
  if (!Object.keys(stars).length) {
    throw new Error("No valid starred courses found.");
  }
  return {
    stars,
    config: sanitizeScheduleConfig(parsed.config),
    name: typeof parsed.name === "string" ? parsed.name : "",
  };
}

// --- formatting helpers ---------------------------------------------------

export const DAY_FIELDS = [
  ["monday", "Mon"],
  ["tuesday", "Tue"],
  ["wednesday", "Wed"],
  ["thursday", "Thu"],
  ["friday", "Fri"],
  ["saturday", "Sat"],
  ["sunday", "Sun"],
];

export function formatDays(m) {
  const days = DAY_FIELDS.filter(([f]) => m[f]).map(([, label]) => label);
  return days.length ? days.join("/") : "";
}

// "1300" -> "1:00 PM"
export function formatTime(t) {
  if (!t || t.length !== 4) return "";
  let h = Number(t.slice(0, 2));
  const min = t.slice(2);
  const ampm = h >= 12 ? "PM" : "AM";
  h = h % 12;
  if (h === 0) h = 12;
  return `${h}:${min} ${ampm}`;
}

export function formatMeeting(m) {
  const days = formatDays(m);
  const time =
    m.begin_time && m.end_time
      ? `${formatTime(m.begin_time)}\u2013${formatTime(m.end_time)}`
      : "TBA";
  return `${days ? days + " " : ""}${time}`.trim() || "TBA";
}

export function locationOf(m) {
  const parts = [];
  const buildingCode = String(m.building ?? "").trim();
  const buildingName =
    m.building_desc && m.building_desc !== "None specified"
      ? m.building_desc
      : BUILDING_NAMES_BY_CODE.get(buildingCode);
  if (buildingName) parts.push(buildingName);
  else if (buildingCode && buildingCode !== "None specified") parts.push(`Building ${buildingCode}`);
  if (m.room && m.room !== "None specified") parts.push(m.room);
  return parts.join(" ") || "\u2014";
}

export function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
  );
}

export function yesNo(v) {
  return v
    ? '<span class="badge badge-yes">Yes</span>'
    : '<span class="badge badge-no">No</span>';
}

export function prereqItems(value) {
  const normalized = String(value ?? "")
    .replace(/\s+/g, " ")
    .replace(/\b(the following)(?=Complete)/gi, "$1;")
    .replace(/\s*;\s*/g, ";")
    .trim();
  if (!normalized) return [];
  return normalized
    .split(";")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function prereqHtml(value) {
  const items = prereqItems(value);
  if (!items.length) return "";
  return `
    <div class="fact-block prereq-block">
      <strong>Prereq/Coreq:</strong>
      <ul class="prereq-list">
        ${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}
      </ul>
    </div>`;
}
