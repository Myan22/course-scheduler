"use strict";

import {
  loadStars,
  saveStars,
  sanitizeStars,
  loadSnapshots,
  saveSnapshots,
  loadActiveSnapshotId,
  saveActiveSnapshotId,
  newSnapshotId,
  snapshotsByNewest,
  snapshotExportJson,
  parseImportedSnapshot,
  SNAPSHOT_VERSION,
  formatMeeting,
  locationOf,
  setBuildingNames,
  escapeHtml,
  yesNo,
  prereqHtml,
} from "./selection.js";
import { openModal, closeModal, promptForName, initModal } from "./modal.js";

let TERMS = [];
let COURSES = [];
const expanded = new Set();
const sortState = { key: "code", dir: "asc" };

// --- starred courses (persisted in localStorage) --------------------------

let stars = loadStars();

function setStar(code, value) {
  if (value > 0) stars.set(code, value);
  else stars.delete(code);
  saveStars(stars);
}

function starSelectHtml(code) {
  const current = Number(stars.get(code) || 0);
  const opts = [0, 1, 2, 3, 4, 5]
    .map(
      (n) =>
        `<option value="${n}"${n === current ? " selected" : ""}>${n === 0 ? "\u2014" : "\u2605".repeat(n)}</option>`
    )
    .join("");
  return `<select class="star-select${current > 0 ? " is-starred" : ""}" data-code="${code}" title="Rate this course">${opts}</select>`;
}

// --- snapshots (named copies of stars, persisted in localStorage) ---------

let snapshots = loadSnapshots();
let activeSnapshotId = loadActiveSnapshotId();

function setActiveSnapshotId(id) {
  activeSnapshotId = id;
  saveActiveSnapshotId(id);
  updateSnapshotBar();
}

function currentStarsObject() {
  return sanitizeStars(Object.fromEntries(stars));
}

function createSnapshot(name) {
  const id = newSnapshotId();
  snapshots[id] = {
    version: SNAPSHOT_VERSION,
    id,
    name,
    createdAt: new Date().toISOString(),
    stars: currentStarsObject(),
  };
  saveSnapshots(snapshots);
  setActiveSnapshotId(id);
  return id;
}

// Stores an externally provided (already validated) stars object as a snapshot.
function importSnapshot(name, starsObject) {
  const id = newSnapshotId();
  snapshots[id] = {
    version: SNAPSHOT_VERSION,
    id,
    name,
    createdAt: new Date().toISOString(),
    stars: sanitizeStars(starsObject),
  };
  saveSnapshots(snapshots);
  return id;
}

function loadSnapshot(id) {
  const snap = snapshots[id];
  if (!snap) return;
  stars = new Map(Object.entries(sanitizeStars(snap.stars)));
  saveStars(stars);
  setActiveSnapshotId(id);
  render();
}

function deleteSnapshot(id) {
  delete snapshots[id];
  saveSnapshots(snapshots);
  if (activeSnapshotId === id) setActiveSnapshotId(null);
}

// True when the live stars differ from the active snapshot (or when stars
// exist with no active snapshot to compare against).
function isSnapshotDirty() {
  const current = currentStarsObject();
  const active = activeSnapshotId ? snapshots[activeSnapshotId] : null;
  if (!active) return Object.keys(current).length > 0;
  const saved = sanitizeStars(active.stars);
  const keys = new Set([...Object.keys(current), ...Object.keys(saved)]);
  for (const key of keys) {
    if (current[key] !== saved[key]) return true;
  }
  return false;
}

function updateSnapshotBar() {
  if (!els.snapshotName) return;
  const active = activeSnapshotId ? snapshots[activeSnapshotId] : null;
  els.snapshotName.textContent = active ? active.name : "None";
  if (els.snapshotDirty) els.snapshotDirty.hidden = !isSnapshotDirty();
}

const els = {
  body: document.getElementById("course-body"),
  count: document.getElementById("count"),
  emptyMsg: document.getElementById("empty-msg"),
  table: document.getElementById("course-table"),
  head: document.querySelector("#course-table thead"),
  search: document.getElementById("search"),
  facultyList: document.getElementById("faculty-list"),
  facultyAll: document.getElementById("faculty-all"),
  facultyNone: document.getElementById("faculty-none"),
  level1: document.getElementById("level-1"),
  level2: document.getElementById("level-2"),
  hasFall: document.getElementById("has-fall"),
  hasSpring: document.getElementById("has-spring"),
  prereq: document.getElementById("prereq"),
  openOnly: document.getElementById("open-only"),
  reset: document.getElementById("reset"),
  snapshotName: document.getElementById("snapshot-name"),
  snapshotDirty: document.getElementById("snapshot-dirty"),
  snapshotSave: document.getElementById("snapshot-save"),
  snapshotChange: document.getElementById("snapshot-change"),
  snapshotExport: document.getElementById("snapshot-export"),
  snapshotImport: document.getElementById("snapshot-import"),
  modalBody: document.getElementById("modal-body"),
};

// --- filter constants -----------------------------------------------------

const DEFAULT_FILTERS = {
  search: "",
  faculties: [],
  levels: [],
  hasFall: false,
  hasSpring: false,
  prereq: "all",
  openOnly: false,
};
const VALID_PREREQ_FILTERS = new Set(["all", "has", "none"]);
let filterSaveTimer = null;

// --- filtering ------------------------------------------------------------

function selectedFaculties() {
  const checked = els.facultyList.querySelectorAll('input[type="checkbox"]:checked');
  return new Set([...checked].map((el) => el.value));
}

function activeFilters() {
  const levels = [];
  if (els.level1.checked) levels.push(1);
  if (els.level2.checked) levels.push(2);
  return {
    search: els.search.value.trim().toLowerCase(),
    faculties: selectedFaculties(),
    levels,
    hasFall: els.hasFall.checked,
    hasSpring: els.hasSpring.checked,
    prereq: els.prereq.value,
    openOnly: els.openOnly.checked,
  };
}

function normalizeFilterPreferences(filters) {
  const raw = filters && typeof filters === "object" ? filters : {};
  return {
    search: typeof raw.search === "string" ? raw.search : DEFAULT_FILTERS.search,
    faculties: Array.isArray(raw.faculties)
      ? raw.faculties.filter((item) => typeof item === "string")
      : DEFAULT_FILTERS.faculties,
    levels: Array.isArray(raw.levels)
      ? raw.levels.map(Number).filter((level) => level === 1 || level === 2)
      : DEFAULT_FILTERS.levels,
    hasFall: Boolean(raw.hasFall),
    hasSpring: Boolean(raw.hasSpring),
    prereq: VALID_PREREQ_FILTERS.has(raw.prereq) ? raw.prereq : DEFAULT_FILTERS.prereq,
    openOnly: Boolean(raw.openOnly),
  };
}

function filtersForSave() {
  const faculties = [...selectedFaculties()].sort((a, b) => a.localeCompare(b));
  const levels = [];
  if (els.level1.checked) levels.push(1);
  if (els.level2.checked) levels.push(2);
  return {
    search: els.search.value,
    faculties,
    levels,
    hasFall: els.hasFall.checked,
    hasSpring: els.hasSpring.checked,
    prereq: els.prereq.value,
    openOnly: els.openOnly.checked,
  };
}

function applyFilterPreferences(filters) {
  const normalized = normalizeFilterPreferences(filters);
  const facultySet = new Set(normalized.faculties);
  els.search.value = normalized.search;
  els.level1.checked = normalized.levels.includes(1);
  els.level2.checked = normalized.levels.includes(2);
  els.hasFall.checked = normalized.hasFall;
  els.hasSpring.checked = normalized.hasSpring;
  els.prereq.value = normalized.prereq;
  els.openOnly.checked = normalized.openOnly;
  for (const el of els.facultyList.querySelectorAll('input[type="checkbox"]')) {
    el.checked = facultySet.has(el.value);
  }
}

async function loadFilterPreferences() {
  try {
    const res = await fetch("/api/preferences/filters");
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data.filters;
  } catch (err) {
    console.warn("Could not load saved filters:", err);
    return DEFAULT_FILTERS;
  }
}

async function saveFilterPreferences() {
  try {
    const res = await fetch("/api/preferences/filters", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filters: filtersForSave() }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `HTTP ${res.status}`);
    }
  } catch (err) {
    console.warn("Could not save filters:", err);
  }
}

function flushFilterSave() {
  clearTimeout(filterSaveTimer);
  filterSaveTimer = null;
  fetch("/api/preferences/filters", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filters: filtersForSave() }),
    keepalive: true,
  }).catch((err) => {
    console.warn("Could not save filters before unload:", err);
  });
}

function queueFilterSave() {
  clearTimeout(filterSaveTimer);
  filterSaveTimer = setTimeout(saveFilterPreferences, 250);
}

function filtersChanged() {
  render();
  queueFilterSave();
}

function courseHasOpenSection(course) {
  return TERMS.some((t) =>
    (course.sections[t.key] || []).some((s) => s.open_section)
  );
}

function matches(course, f) {
  if (f.search) {
    const hay = `${course.course_code} ${course.course_name}`.toLowerCase();
    if (!hay.includes(f.search)) return false;
  }
  if (f.faculties.size && !f.faculties.has(course.course_faculty)) return false;
  if (f.levels.length && !f.levels.includes(Number(course.course_level))) return false;
  if (
    (f.hasFall || f.hasSpring) &&
    !((f.hasFall && course.has_fall_2026) || (f.hasSpring && course.has_spring_2027))
  ) {
    return false;
  }
  if (f.prereq !== "all") {
    const hasPrereq = !!(course.prereq_coreq && course.prereq_coreq.trim());
    if (f.prereq === "has" && !hasPrereq) return false;
    if (f.prereq === "none" && hasPrereq) return false;
  }
  if (f.openOnly && !courseHasOpenSection(course)) return false;
  return true;
}

// --- rendering ------------------------------------------------------------

function totalClasses(course) {
  return TERMS.reduce((n, t) => n + (course.sections[t.key] || []).length, 0);
}

function openSeats(course) {
  return TERMS.reduce(
    (sum, t) =>
      sum +
      (course.sections[t.key] || []).reduce((n, s) => n + (s.seats_available || 0), 0),
    0
  );
}

const SORT_VALUES = {
  star: (c) => Number(stars.get(c.course_code) || 0),
  code: (c) => c.course_code || "",
  name: (c) => (c.course_name || "").toLowerCase(),
  faculty: (c) => c.course_faculty || "",
  level: (c) => Number(c.course_level) || 0,
  units: (c) => parseFloat(c.units) || 0,
  fall: (c) => (c.has_fall_2026 ? 1 : 0),
  spring: (c) => (c.has_spring_2027 ? 1 : 0),
  classes: (c) => totalClasses(c),
  seats: (c) => openSeats(c),
};

function applySort(list) {
  const accessor = SORT_VALUES[sortState.key] || SORT_VALUES.code;
  const dir = sortState.dir === "desc" ? -1 : 1;
  return [...list].sort((a, b) => {
    const va = accessor(a);
    const vb = accessor(b);
    let cmp;
    if (typeof va === "number" && typeof vb === "number") cmp = va - vb;
    else cmp = String(va).localeCompare(String(vb));
    if (cmp === 0) cmp = a.course_code.localeCompare(b.course_code); // stable tiebreak
    return cmp * dir;
  });
}

function updateSortIndicators() {
  for (const th of els.head.querySelectorAll("th.sortable")) {
    const active = th.dataset.sort === sortState.key;
    th.classList.toggle("sorted", active);
    th.setAttribute(
      "aria-sort",
      active ? (sortState.dir === "asc" ? "ascending" : "descending") : "none"
    );
    const arrow = active ? (sortState.dir === "asc" ? " \u25b2" : " \u25bc") : "";
    th.dataset.arrow = arrow;
  }
}

function sortBy(key) {
  if (sortState.key === key) {
    sortState.dir = sortState.dir === "asc" ? "desc" : "asc";
  } else {
    sortState.key = key;
    // Sensible default direction: text ascending, numeric/flags descending.
    sortState.dir = ["code", "name", "faculty"].includes(key) ? "asc" : "desc";
  }
  render();
}

function sectionRowsHtml(sections, openOnly) {
  const shown = openOnly ? sections.filter((s) => s.open_section) : sections;
  if (!shown.length) {
    return '<tr><td colspan="7" class="muted">No sections.</td></tr>';
  }
  return shown
    .map((s) => {
      const times =
        s.meetings.length > 0
          ? s.meetings.map(formatMeeting).join("<br>")
          : "TBA";
      const loc =
        s.meetings.length > 0
          ? s.meetings.map(locationOf).join("<br>")
          : "\u2014";
      const seats = `${s.enrollment ?? 0}/${s.max_enrollment ?? 0}`;
      const status = s.open_section
        ? '<span class="badge badge-yes">Open</span>'
        : '<span class="badge badge-no">Full</span>';
      return `
        <tr>
          <td><span class="seq">${escapeHtml(s.sequence)}</span></td>
          <td>${escapeHtml(s.schedule_type)}</td>
          <td>${times}</td>
          <td>${loc}</td>
          <td>${escapeHtml(s.instructors || "\u2014")}</td>
          <td class="col-center">${seats} ${status}</td>
          <td>${escapeHtml(s.campus || "")}<br><span class="muted">${escapeHtml(s.instructional_method || "")}</span></td>
        </tr>`;
    })
    .join("");
}

function termBlockHtml(course, term, openOnly) {
  const sections = course.sections[term.key] || [];
  const link = course[`${term.key}_link`];
  const header = `
    <div class="term-head">
      <h4>${escapeHtml(term.label)} <span class="muted">(${sections.length} ${sections.length === 1 ? "section" : "sections"})</span></h4>
      ${link ? `<a class="banner-link" href="${escapeHtml(link)}" target="_blank" rel="noopener">Open in Banner \u2197</a>` : ""}
    </div>`;
  if (!sections.length) {
    return `${header}<p class="muted no-sections">No classes scheduled.</p>`;
  }
  return `
    ${header}
    <table class="section-table">
      <thead>
        <tr><th>Sec</th><th>Type</th><th>Days / Time</th><th>Location</th><th>Instructor</th><th class="col-center">Seats</th><th>Campus</th></tr>
      </thead>
      <tbody>${sectionRowsHtml(sections, openOnly)}</tbody>
    </table>`;
}

function detailHtml(course, openOnly) {
  const meta = [];
  if (course.description) meta.push(`<p class="desc">${escapeHtml(course.description)}</p>`);
  const facts = [];
  if (course.hours) facts.push(`<p><strong>Hours (lec-lab-tut):</strong> ${escapeHtml(course.hours)}</p>`);
  if (course.notes) facts.push(`<p><strong>Notes:</strong> ${escapeHtml(course.notes)}</p>`);
  if (course.prereq_coreq) facts.push(prereqHtml(course.prereq_coreq));
  if (facts.length) meta.push(`<div class="facts">${facts.join("")}</div>`);

  const terms = TERMS.map((t) => `<div class="term-block">${termBlockHtml(course, t, openOnly)}</div>`).join("");
  return `<div class="detail">${meta.join("")}<div class="terms">${terms}</div></div>`;
}

function render() {
  const f = activeFilters();
  const visible = applySort(COURSES.filter((c) => matches(c, f)));
  updateSortIndicators();

  els.count.textContent = `Showing ${visible.length} of ${COURSES.length} courses`;
  els.emptyMsg.hidden = visible.length > 0;
  els.table.hidden = visible.length === 0;

  const rows = [];
  for (const c of visible) {
    const isOpen = expanded.has(c.course_code);
    const classes = totalClasses(c);
    const seats = openSeats(c);
    rows.push(`
      <tr class="course-row${isOpen ? " is-open" : ""}" data-code="${escapeHtml(c.course_code)}">
        <td class="col-expand"><span class="caret">${isOpen ? "\u25be" : "\u25b8"}</span></td>
        <td class="star-cell">${starSelectHtml(c.course_code)}</td>
        <td class="code">${escapeHtml(c.course_code)}</td>
        <td>${escapeHtml(c.course_name)}</td>
        <td>${escapeHtml(c.course_faculty)}</td>
        <td class="col-num">${escapeHtml(c.course_level)}</td>
        <td class="col-num">${escapeHtml(c.units)}</td>
        <td class="col-center">${yesNo(c.has_fall_2026)}</td>
        <td class="col-center">${yesNo(c.has_spring_2027)}</td>
        <td class="col-center">${classes ? `<span class="badge badge-count">${classes}</span>` : "\u2014"}</td>
        <td class="col-num">${classes ? seats : "\u2014"}</td>
      </tr>`);
    if (isOpen) {
      rows.push(`<tr class="detail-row"><td colspan="11">${detailHtml(c, f.openOnly)}</td></tr>`);
    }
  }
  els.body.innerHTML = rows.join("");
}

// --- snapshot dialogs -----------------------------------------------------

function openSaveSnapshotDialog() {
  promptForName({
    title: "Save snapshot",
    label: "Name this snapshot",
    initial: "",
    confirmLabel: "Save",
    onConfirm: (name, close) => {
      createSnapshot(name);
      close();
    },
  });
}

function openChangeSnapshotDialog() {
  const list = snapshotsByNewest(snapshots);
  let bodyHtml;
  if (!list.length) {
    bodyHtml = `<p class="modal-empty">No snapshots saved yet. Use "Snapshot" to create one.</p>`;
  } else {
    bodyHtml = `<ul class="snapshot-list">${list
      .map((snap) => {
        const count = Object.keys(sanitizeStars(snap.stars)).length;
        const isActive = snap.id === activeSnapshotId;
        return `
          <li class="snapshot-item${isActive ? " is-active" : ""}" data-id="${escapeHtml(snap.id)}">
            <div class="snapshot-meta">
              <span class="snapshot-item-name">${escapeHtml(snap.name)}</span>
              <span class="snapshot-item-info">${count} starred${isActive ? " \u00b7 current" : ""}</span>
            </div>
            <div class="snapshot-item-actions">
              <button type="button" class="snap-load" data-id="${escapeHtml(snap.id)}">Load</button>
              <button type="button" class="snap-delete" data-id="${escapeHtml(snap.id)}" title="Delete snapshot">Delete</button>
            </div>
          </li>`;
      })
      .join("")}</ul>`;
  }

  openModal({
    title: "Change snapshot",
    bodyHtml,
    actions: [{ label: "Close", onClick: ({ close }) => close() }],
    onOpen: () => {
      els.modalBody.querySelectorAll(".snap-load").forEach((btn) => {
        btn.addEventListener("click", () => {
          loadSnapshot(btn.dataset.id);
          closeModal();
        });
      });
      els.modalBody.querySelectorAll(".snap-delete").forEach((btn) => {
        btn.addEventListener("click", () => {
          deleteSnapshot(btn.dataset.id);
          openChangeSnapshotDialog();
        });
      });
    },
  });
}

function openExportSnapshotDialog() {
  const active = activeSnapshotId ? snapshots[activeSnapshotId] : null;
  const snap = active || {
    name: "Current stars",
    createdAt: new Date().toISOString(),
    stars: currentStarsObject(),
  };
  const json = snapshotExportJson(snap);

  openModal({
    title: `Export: ${snap.name}`,
    bodyHtml: `
      <p class="modal-hint">Copy this JSON to back up or share the snapshot.</p>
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

function openImportSnapshotDialog() {
  openModal({
    title: "Import snapshot",
    bodyHtml: `
      <p class="modal-hint">Paste exported snapshot JSON below.</p>
      <textarea class="modal-textarea" id="modal-import-text" placeholder='{ "stars": { "CSC110": 5 } }'></textarea>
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
            result = parseImportedSnapshot(ta.value);
          } catch (err) {
            errorEl.textContent = err.message;
            errorEl.hidden = false;
            return;
          }
          promptForName({
            title: "Name imported snapshot",
            label: "Save as",
            initial: result.name,
            confirmLabel: "Import",
            onConfirm: (name, close) => {
              const id = importSnapshot(name, result.stars);
              loadSnapshot(id);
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

function toggleRow(code) {
  if (expanded.has(code)) expanded.delete(code);
  else expanded.add(code);
  render();
}

function wireEvents() {
  els.body.addEventListener("click", (e) => {
    if (e.target.closest("a")) return; // let links work normally
    if (e.target.closest(".star-cell")) return; // don't expand when rating
    const row = e.target.closest(".course-row");
    if (row) toggleRow(row.dataset.code);
  });

  els.body.addEventListener("change", (e) => {
    const sel = e.target.closest(".star-select");
    if (!sel) return;
    setStar(sel.dataset.code, Number(sel.value));
    sel.classList.toggle("is-starred", Number(sel.value) > 0);
    updateSnapshotBar();
  });

  const inputs = [
    els.search, els.level1, els.level2,
    els.hasFall, els.hasSpring, els.prereq, els.openOnly,
  ];
  for (const el of inputs) {
    el.addEventListener("input", filtersChanged);
    el.addEventListener("change", filtersChanged);
  }

  els.head.addEventListener("click", (e) => {
    const th = e.target.closest("th.sortable");
    if (th) sortBy(th.dataset.sort);
  });

  els.facultyList.addEventListener("change", filtersChanged);
  els.facultyAll.addEventListener("click", () => setAllFaculties(true));
  els.facultyNone.addEventListener("click", () => setAllFaculties(false));

  els.reset.addEventListener("click", () => {
    els.search.value = "";
    els.prereq.value = "all";
    setAllFaculties(false, false);
    for (const el of [els.level1, els.level2, els.hasFall, els.hasSpring, els.openOnly]) {
      el.checked = false;
    }
    render();
    queueFilterSave();
  });

  els.snapshotSave.addEventListener("click", openSaveSnapshotDialog);
  els.snapshotChange.addEventListener("click", openChangeSnapshotDialog);
  els.snapshotExport.addEventListener("click", openExportSnapshotDialog);
  els.snapshotImport.addEventListener("click", openImportSnapshotDialog);

  initModal();

  window.addEventListener("beforeunload", flushFilterSave);
}

function setAllFaculties(checked, shouldRender = true) {
  for (const el of els.facultyList.querySelectorAll('input[type="checkbox"]')) {
    el.checked = checked;
  }
  if (!shouldRender) return;
  render();
  queueFilterSave();
}

function populateFaculties() {
  // Map each faculty code to its full name (the `section` field, e.g. "Mathematics (MATH)").
  const names = new Map();
  for (const c of COURSES) {
    if (c.course_faculty && !names.has(c.course_faculty)) {
      names.set(c.course_faculty, c.section || c.course_faculty);
    }
  }
  const faculties = [...names.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  els.facultyList.innerHTML = faculties
    .map(
      ([code, name]) =>
        `<label class="check"><input type="checkbox" value="${escapeHtml(code)}" /> ${escapeHtml(name)}</label>`
    )
    .join("");
}

async function init() {
  try {
    const [res, locsRes, savedFilters] = await Promise.all([
      fetch("/api/courses"),
      fetch("/api/locations").catch(() => null),
      loadFilterPreferences(),
    ]);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    if (locsRes && locsRes.ok) {
      setBuildingNames((await locsRes.json()).locations || []);
    }
    TERMS = data.terms;
    COURSES = data.courses;
    populateFaculties();
    applyFilterPreferences(savedFilters);
    wireEvents();
    updateSnapshotBar();
    render();
  } catch (err) {
    els.count.textContent = `Failed to load data: ${err.message}`;
    els.table.hidden = true;
  }
}

init();
