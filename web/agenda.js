"use strict";

// Agenda renderer for the schedule builder.
//
// Turns a solver result (from web/scheduler.js `solveSchedule`) plus the live
// config into two custom CSS day-grid agendas (one per term), a list of
// TBA-only placements under each grid, and translucent ghost chips that surface
// contested slots / swap opportunities. Unplaced courses are reported inline in
// the selected-courses list (web/schedule.js), not in a separate tray here.
//
// Layout strategy (no third-party calendar lib): each term is a CSS grid with
// a time gutter + one lane per selected day. Lanes share a fixed pixel height
// proportional to the visible time range; class blocks are absolutely
// positioned inside their day lane by minutes-since-midnight. Overlapping
// blocks within a lane are column-packed so they sit side by side. Ghost chips
// (candidate placements of unplaced courses) are drawn on a translucent
// overlay so they read as "this could go here".

import {
  toMinutes,
  sectionToBlocks,
  blocksConflict,
  earliestStart,
  paddingFor,
} from "./scheduler.js";
import { locationOf, formatMeeting, escapeHtml } from "./selection.js";

// Default walking pace used to turn a building-to-building distance into the
// minutes a student needs to get from one class to the next (~1.4 m/s). The
// user can override this via the walking-speed input (config.walkingSpeed).
const WALKING_SPEED_METERS_PER_HOUR = 5000;

// Great-circle distance in meters between two { lat, lng } points.
function haversineMeters(a, b) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Vertical scale: pixels per minute. An hour is PX_PER_MIN * 60 px tall.
const PX_PER_MIN = 0.8;
// Fallback visible window when nothing has fixed times yet (8 AM – 6 PM).
const DEFAULT_MIN = 8 * 60;
const DEFAULT_MAX = 18 * 60;
// Cap ghost chips per term so a busy timetable stays legible.
const MAX_GHOSTS_PER_TERM = 8;

const DAY_ORDER = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
];
const DAY_LABELS = {
  monday: "Mon",
  tuesday: "Tue",
  wednesday: "Wed",
  thursday: "Thu",
  friday: "Fri",
  saturday: "Sat",
  sunday: "Sun",
};

// Stable per-course hue so a course keeps its color across both terms.
function hueFor(code) {
  let h = 0;
  for (const ch of String(code)) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}

function courseNumber(code) {
  const match = String(code || "").match(/\d+/);
  return match ? Number(match[0]) : Number.POSITIVE_INFINITY;
}

function minutesLabel(min) {
  let h = Math.floor(min / 60);
  const m = min % 60;
  const ap = h >= 12 ? "PM" : "AM";
  h = h % 12;
  if (h === 0) h = 12;
  return `${h}:${String(m).padStart(2, "0")} ${ap}`;
}

function hourLabel(min) {
  let h = Math.floor(min / 60);
  const ap = h >= 12 ? "PM" : "AM";
  h = h % 12;
  if (h === 0) h = 12;
  return `${h} ${ap}`;
}

// Interval-partition blocks within a single lane so overlapping ones get
// distinct columns. Mutates/returns items annotated with { col, cols }.
function packColumns(blocks) {
  const sorted = [...blocks].sort((a, b) => a.start - b.start || a.end - b.end);
  const colEnds = [];
  for (const b of sorted) {
    let placed = false;
    for (let i = 0; i < colEnds.length; i++) {
      if (colEnds[i] <= b.start) {
        b.col = i;
        colEnds[i] = b.end;
        placed = true;
        break;
      }
    }
    if (!placed) {
      b.col = colEnds.length;
      colEnds.push(b.end);
    }
  }
  const cols = colEnds.length || 1;
  for (const b of sorted) b.cols = cols;
  return sorted;
}

// Expands a placed solver item into per-day grid blocks, resolving each
// block's room from the matching meeting for richer labels.
function placedBlocks(item) {
  const out = [];
  for (const b of item.blocks || []) {
    const meeting = (item.meetings || []).find(
      (m) =>
        m[b.day] &&
        toMinutes(m.begin_time) === b.start &&
        toMinutes(m.end_time) === b.end
    );
    out.push({
      day: b.day,
      start: b.start,
      end: b.end,
      code: item.code,
      name: item.name,
      rating: item.rating,
      pinned: item.pinned,
      mandatory: item.mandatory,
      loc: meeting ? locationOf(meeting) : "",
      // Building code (matches locations.json `code`) so travel distance
      // between consecutive classes can be looked up later.
      building: meeting ? String(meeting.building ?? "").trim() : "",
    });
  }
  return out;
}

// Measures the walk between every back-to-back class pair on a single day.
// Blocks are time-sorted and only adjacent pairs are compared. A pair is
// skipped when either building lacks coordinates or both classes share the
// same building. Returns { fromEnd, toStart, distanceMeters, needMin, gapMin,
// tooFar } for each measurable pair (tooFar = required walk exceeds the gap).
function computeTravelLinks(blocksForDay, locations, speed) {
  if (!locations || typeof locations.get !== "function") return [];
  const metersPerHour =
    Number.isFinite(speed) && speed > 0 ? speed : WALKING_SPEED_METERS_PER_HOUR;
  const sorted = [...blocksForDay].sort((a, b) => a.start - b.start || a.end - b.end);
  const links = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    const prev = sorted[i];
    const next = sorted[i + 1];
    if (!prev.building || !next.building) continue;
    if (prev.building === next.building) continue;
    const from = locations.get(prev.building);
    const to = locations.get(next.building);
    if (!from || !to) continue;
    const gapMin = next.start - prev.end;
    if (gapMin < 0) continue; // overlapping; not a back-to-back walk
    const distanceMeters = haversineMeters(from, to);
    const needMin = (distanceMeters / metersPerHour) * 60;
    links.push({
      fromEnd: prev.end,
      toStart: next.start,
      distanceMeters,
      needMin,
      gapMin,
      tooFar: needMin > gapMin,
    });
  }
  return links;
}

// "320 m" for short hops, "1.2 km" once we cross a kilometer.
function formatDistance(meters) {
  if (meters >= 1000) return `${(meters / 1000).toFixed(1)} km`;
  return `${Math.round(meters)} m`;
}

// Builds ghost (contested-slot) candidates for courses that did NOT get placed
// but still have a section that physically fits the grid. Each ghost points at
// the slot a course could occupy and why it lost it (conflict with placed
// course(s), or the term cap being full).
function computeGhosts(result, config) {
  const terms = Array.isArray(config.terms) ? config.terms : [];
  const termKeys = terms.map((t) => t.key);
  const daySet = new Set(
    (Array.isArray(config.days) ? config.days : []).filter((d) =>
      DAY_ORDER.includes(d)
    )
  );
  const perCourse =
    config.perCourse && typeof config.perCourse === "object"
      ? config.perCourse
      : {};
  const minGap = Number.isFinite(config.minGap) ? config.minGap : 0;
  const openOnly = !!config.openOnly;
  const capacity = Number.isFinite(result.capacity)
    ? result.capacity
    : Number.isFinite(config.classesPerTerm)
    ? config.classesPerTerm
    : 0;
  const stars = config.stars && typeof config.stars === "object" ? config.stars : {};
  const courses = Array.isArray(config.courses) ? config.courses : [];

  const placedCodes = new Set();
  const termCount = {};
  for (const t of termKeys) {
    termCount[t] = (result.byTerm?.[t] || []).length;
    for (const p of result.byTerm?.[t] || []) placedCodes.add(p.code);
  }

  const ghostsByTerm = {};
  for (const t of termKeys) ghostsByTerm[t] = [];

  for (const course of courses) {
    const code = course.course_code;
    const rating = Number(stars[code] || 0);
    if (rating <= 0 || placedCodes.has(code)) continue;

    const pin = perCourse[code]?.pin;
    const pinned = !!pin && pin !== "auto" && termKeys.includes(pin);
    const allowedTerms = pinned ? [pin] : termKeys;
    const pad = paddingFor(code, perCourse, minGap);

    for (const termKey of allowedTerms) {
      const placedHere = result.byTerm?.[termKey] || [];
      let best = null;
      for (const section of course.sections?.[termKey] || []) {
        if (openOnly && !section.open_section) continue;
        const res = sectionToBlocks(section, daySet);
        if (!res.ok || res.blocks.length === 0) continue;

        const conflicts = [];
        for (const p of placedHere) {
          if (blocksConflict(res.blocks, p.blocks, Math.max(pad, p.pad))) {
            conflicts.push(p.code);
          }
        }
        const capBlocked = conflicts.length === 0 && termCount[termKey] >= capacity;
        const cand = {
          blocks: res.blocks,
          start: earliestStart(res.blocks),
          conflicts: [...new Set(conflicts)],
          capBlocked,
        };
        // Prefer the candidate that conflicts with the fewest placed courses,
        // then the earliest one.
        if (
          !best ||
          cand.conflicts.length < best.conflicts.length ||
          (cand.conflicts.length === best.conflicts.length && cand.start < best.start)
        ) {
          best = cand;
        }
      }
      if (best) {
        ghostsByTerm[termKey].push({
          code,
          name: course.course_name || "",
          rating,
          conflicts: best.conflicts,
          capBlocked: best.capBlocked,
          blocks: best.blocks,
        });
      }
    }
  }

  // Keep the most relevant ghosts (highest rated, then lowest course number).
  for (const t of termKeys) {
    ghostsByTerm[t].sort(
      (a, b) =>
        b.rating - a.rating ||
        courseNumber(a.code) - courseNumber(b.code) ||
        String(a.code).localeCompare(String(b.code))
    );
    ghostsByTerm[t] = ghostsByTerm[t].slice(0, MAX_GHOSTS_PER_TERM);
  }
  return ghostsByTerm;
}

// Min/max visible minute across every block we intend to draw, snapped to whole
// hours and clamped to a sane default window.
function timeBounds(allBlocks) {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const b of allBlocks) {
    if (b.start < min) min = b.start;
    if (b.end > max) max = b.end;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    return { min: DEFAULT_MIN, max: DEFAULT_MAX };
  }
  min = Math.min(min, DEFAULT_MIN);
  max = Math.max(max, DEFAULT_MAX);
  min = Math.floor(min / 60) * 60;
  max = Math.ceil(max / 60) * 60;
  return { min, max };
}

function blockStyle(b, bounds, opts = {}) {
  const top = (b.start - bounds.min) * PX_PER_MIN;
  const height = Math.max(16, (b.end - b.start) * PX_PER_MIN - 2);
  // Lay packed columns across the lane. Ghosts share a translucent overlay on
  // the right portion of the lane so they don't hide the solid placement.
  const laneLeft = opts.ghost ? 42 : 0;
  const laneSpan = opts.ghost ? 56 : 100;
  const colW = laneSpan / (b.cols || 1);
  const left = laneLeft + (b.col || 0) * colW;
  const width = colW;
  return (
    `top:${top.toFixed(1)}px;height:${height.toFixed(1)}px;` +
    `left:${left.toFixed(2)}%;width:calc(${width.toFixed(2)}% - 3px);`
  );
}

function placedBlockHtml(b, bounds, termKey) {
  const hue = hueFor(b.code);
  const cls = `cal-block is-clickable${b.pinned ? " is-pinned" : ""}`;
  const titleBits = [
    b.code,
    b.name,
    `${minutesLabel(b.start)}\u2013${minutesLabel(b.end)}`,
  ];
  if (b.loc) titleBits.push(b.loc);
  titleBits.push(b.pinned ? "Click to unpin" : "Click to pin to this term");
  const marker = b.pinned
    ? '<span class="cb-marker" title="Pinned to this term">\u{1F4CC}</span>'
    : b.mandatory
    ? '<span class="cb-marker" title="5-star (mandatory)">\u2605</span>'
    : "";
  return `
    <div class="${cls}" data-pin-code="${escapeHtml(b.code)}" data-pin-term="${escapeHtml(
    termKey || ""
  )}" style="${blockStyle(b, bounds)}--hue:${hue}" title="${escapeHtml(
    titleBits.join(" \u00b7 ")
  )}">
      ${marker}
      <span class="cb-code">${escapeHtml(b.code)}</span>
      <span class="cb-time">${escapeHtml(
        `${minutesLabel(b.start)}\u2013${minutesLabel(b.end)}`
      )}</span>
      ${b.loc ? `<span class="cb-loc">${escapeHtml(b.loc)}</span>` : ""}
    </div>`;
}

function ghostHint(ghost) {
  if (ghost.conflicts.length) {
    const label = ghost.conflicts.slice(0, 2).join(", ");
    const more = ghost.conflicts.length > 2 ? "\u2026" : "";
    return `swap ${label}${more}`;
  }
  if (ghost.capBlocked) return "term full";
  return "open slot";
}

function ghostBlockHtml(b, bounds, termKey) {
  const hue = hueFor(b.code);
  const title = `${b.code} could take this slot \u2014 ${b.hint} \u00b7 Click to pin & swap`;
  return `
    <div class="cal-block is-ghost is-clickable" data-pin-code="${escapeHtml(
      b.code
    )}" data-pin-term="${escapeHtml(termKey || "")}" style="${blockStyle(b, bounds, {
      ghost: true,
    })}--hue:${hue}" title="${escapeHtml(title)}">
      <span class="cb-code">${escapeHtml(b.code)}</span>
      <span class="cb-hint">${escapeHtml(b.hint)}</span>
    </div>`;
}

// A connector spanning the gap between two consecutive classes, labeled with
// the walking distance between their buildings. Turns red when the walk can't
// be made in time.
function travelLineHtml(link, bounds) {
  const top = (link.fromEnd - bounds.min) * PX_PER_MIN;
  const height = Math.max(2, (link.toStart - link.fromEnd) * PX_PER_MIN);
  const dist = formatDistance(link.distanceMeters);
  const minLabel = `${link.needMin.toFixed(1)} min`;
  const need = Math.ceil(link.needMin);
  const gap = Math.round(link.gapMin);
  const title = link.tooFar
    ? `${dist} \u00b7 needs ${need} min, only ${gap} min gap`
    : `${dist} \u00b7 ${need} min walk, ${gap} min gap`;
  const cls = `cal-travel-line${link.tooFar ? " is-far" : ""}`;
  return `<div class="${cls}" style="top:${top.toFixed(1)}px;height:${height.toFixed(
    1
  )}px" title="${escapeHtml(title)}"><span class="cal-travel-dist">${escapeHtml(
    `${dist} ${minLabel}`
  )}</span></div>`;
}

function laneHtml(day, placed, ghosts, bounds, termKey, travel) {
  const placedForDay = packColumns(placed.filter((b) => b.day === day));
  const ghostForDay = packColumns(ghosts.filter((b) => b.day === day));
  let travelLines = "";
  if (travel && travel.show) {
    travelLines = computeTravelLinks(placedForDay, travel.locations, travel.speed)
      .map((link) => travelLineHtml(link, bounds))
      .join("");
  }
  const blocks = [
    ...placedForDay.map((b) => placedBlockHtml(b, bounds, termKey)),
    ...ghostForDay.map((b) => ghostBlockHtml(b, bounds, termKey)),
    travelLines,
  ].join("");
  return `<div class="cal-lane" data-day="${day}">${blocks}</div>`;
}

function calendarHtml(days, placed, ghosts, bounds, termKey, travel) {
  const heightPx = (bounds.max - bounds.min) * PX_PER_MIN;
  const hourPx = 60 * PX_PER_MIN;

  const heads = days
    .map((d) => `<div class="cal-dayhead">${DAY_LABELS[d] || d}</div>`)
    .join("");

  const hourLabels = [];
  for (let m = bounds.min; m <= bounds.max; m += 60) {
    const top = (m - bounds.min) * PX_PER_MIN;
    hourLabels.push(
      `<div class="cal-hour" style="top:${top.toFixed(1)}px">${hourLabel(m)}</div>`
    );
  }

  const lanes = days
    .map((d) => laneHtml(d, placed, ghosts, bounds, termKey, travel))
    .join("");

  return `
    <div class="agenda-cal" style="--cols:${days.length};--hourh:${hourPx}px">
      <div class="cal-head">
        <div class="cal-corner"></div>
        ${heads}
      </div>
      <div class="cal-body" style="height:${heightPx.toFixed(1)}px">
        <div class="cal-times">${hourLabels.join("")}</div>
        ${lanes}
      </div>
    </div>`;
}

function renderTbaList(mount, tbaItems) {
  if (!mount) return;
  if (!tbaItems.length) {
    mount.hidden = true;
    mount.innerHTML = "";
    return;
  }
  mount.hidden = false;
  const chips = tbaItems
    .map(
      (p) =>
        `<li title="${escapeHtml(p.name || "")}"><span class="tba-code">${escapeHtml(
          p.code
        )}</span> <span class="tba-note">TBA</span></li>`
    )
    .join("");
  mount.innerHTML = `<h3>No fixed time</h3><ul>${chips}</ul>`;
}

function renderAgenda(slot, term, items, ghosts, days, bounds, termKey, travel) {
  if (slot.title) slot.title.textContent = term ? term.label : slot.title.textContent;

  const placed = items.filter((p) => (p.blocks || []).length > 0);
  const tba = items.filter((p) => (p.blocks || []).length === 0);

  if (slot.meta) {
    slot.meta.textContent = items.length
      ? `${items.length} placed`
      : "Nothing placed";
  }

  if (slot.grid) {
    if (!days.length) {
      slot.grid.innerHTML = `<p class="cal-empty">No days selected.</p>`;
    } else if (!placed.length && !ghosts.length) {
      slot.grid.innerHTML = `<p class="cal-empty">No timed classes placed.</p>`;
    } else {
      const placedBlk = placed.flatMap(placedBlocks);
      const ghostBlk = ghosts.flatMap((g) =>
        g.blocks.map((b) => ({ ...b, code: g.code, hint: ghostHint(g) }))
      );
      slot.grid.innerHTML = calendarHtml(days, placedBlk, ghostBlk, bounds, termKey, travel);
    }
  }

  renderTbaList(slot.tba, tba);
}

// Wires a single delegated click listener on the agendas container so clicking
// a placed or ghost class block triggers a pin/unpin. Attached once; the latest
// callback is kept in a module-level ref so re-renders don't stack listeners.
let pinClickHandler = null;
let onPinCourseRef = null;

function ensurePinListener() {
  const container = document.getElementById("agendas");
  if (!container || pinClickHandler) return;
  pinClickHandler = (e) => {
    const block = e.target.closest("[data-pin-code]");
    if (!block || !container.contains(block)) return;
    const code = block.dataset.pinCode;
    const termKey = block.dataset.pinTerm;
    if (code && typeof onPinCourseRef === "function") {
      onPinCourseRef(code, termKey);
    }
  };
  container.addEventListener("click", pinClickHandler);
}

// Builds the plain-text "selection sheet": for each term, the single class the
// solver picked for every placed course (Section + CRN + meeting times + room +
// instructor), so the user can register each one by hand in Banner. When a
// course offered several interchangeable classes, the chosen one is still named
// outright (with a "1 of N" hint) since only one is needed.
function selectionSheetText(result, config) {
  const terms = Array.isArray(config.terms) ? config.terms : [];
  const termByKey = new Map(terms.map((t) => [t.key, t]));
  const termKeys = Array.isArray(result.terms)
    ? result.terms
    : terms.map((t) => t.key);
  const courseByCode = new Map(
    (Array.isArray(config.courses) ? config.courses : []).map((c) => [
      c.course_code,
      c,
    ])
  );

  const lines = [];
  let total = 0;
  for (const key of termKeys) {
    const term = termByKey.get(key);
    const items = result.byTerm?.[key] || [];
    total += items.length;
    lines.push(
      `=== ${term ? term.label : key} \u2014 ${items.length} ${
        items.length === 1 ? "class" : "classes"
      } ===`
    );
    lines.push("");
    if (!items.length) {
      lines.push("  (nothing scheduled)");
      lines.push("");
      continue;
    }
    for (const item of items) {
      const section = item.section || {};
      const course = courseByCode.get(item.code);
      const offered = course ? (course.sections?.[key] || []).length : 0;

      lines.push(`${item.code} \u2014 ${item.name || ""}`.trimEnd());

      const idBits = [];
      if (section.sequence) idBits.push(`Section ${section.sequence}`);
      if (section.crn) idBits.push(`CRN ${section.crn}`);
      if (section.schedule_type) idBits.push(section.schedule_type);
      const altNote = offered > 1 ? `   (1 of ${offered} class options)` : "";
      if (idBits.length) lines.push(`  ${idBits.join(" \u00b7 ")}${altNote}`);

      const meetings = item.meetings || [];
      if (meetings.length) {
        for (const m of meetings) {
          const when = formatMeeting(m);
          const where = locationOf(m);
          lines.push(
            `  ${when}${where && where !== "\u2014" ? `  @ ${where}` : ""}`
          );
        }
      } else {
        lines.push("  Time TBA");
      }

      if (section.instructors) lines.push(`  Instructor: ${section.instructors}`);
      lines.push("");
    }
  }

  if (!total) {
    return "No classes scheduled yet. Star some courses and press Schedule it.\n";
  }
  return lines.join("\n").replace(/\n+$/, "\n");
}

// Renders the selection sheet into the page (a plain <pre> so the text can be
// selected/copied verbatim). No-op when the mount is absent.
export function renderSelectionSheet(result, config) {
  const body = document.getElementById("selection-sheet-body");
  if (!body) return;
  body.textContent = selectionSheetText(result, config);
}

// Public entry point: render both term grids from a solver result. Unplaced
// courses are surfaced inline in the schedule builder's selected-courses list
// (see web/schedule.js), so there is no separate tray to render here.
// `onPinCourse(code, termKey)` is invoked when the user clicks a class block.
export function renderSchedule(result, config, { onPinCourse } = {}) {
  onPinCourseRef = typeof onPinCourse === "function" ? onPinCourse : null;
  ensurePinListener();

  const terms = Array.isArray(config.terms) ? config.terms : [];
  const termByKey = new Map(terms.map((t) => [t.key, t]));
  const termKeys = Array.isArray(result.terms) ? result.terms : terms.map((t) => t.key);

  const days = DAY_ORDER.filter((d) =>
    (Array.isArray(config.days) ? config.days : []).includes(d)
  );

  const ghostsByTerm = computeGhosts(result, config);

  // Shared time window so both grids line up on the same vertical scale.
  const everyBlock = [];
  for (const key of termKeys) {
    for (const p of result.byTerm?.[key] || []) {
      for (const b of p.blocks || []) everyBlock.push(b);
    }
    for (const g of ghostsByTerm[key] || []) {
      for (const b of g.blocks) everyBlock.push(b);
    }
  }
  const bounds = timeBounds(everyBlock);

  const travel = {
    show: !!config.showTravel,
    locations: config.locations,
    speed: config.walkingSpeed,
  };

  const slots = [
    {
      title: document.getElementById("title-fall"),
      meta: document.getElementById("meta-fall"),
      grid: document.getElementById("grid-fall"),
      tba: document.getElementById("tba-fall"),
    },
    {
      title: document.getElementById("title-spring"),
      meta: document.getElementById("meta-spring"),
      grid: document.getElementById("grid-spring"),
      tba: document.getElementById("tba-spring"),
    },
  ];

  slots.forEach((slot, i) => {
    const key = termKeys[i];
    const term = key ? termByKey.get(key) : null;
    const items = (key && result.byTerm?.[key]) || [];
    const ghosts = (key && ghostsByTerm[key]) || [];
    renderAgenda(slot, term, items, ghosts, days, bounds, key, travel);
  });

  renderSelectionSheet(result, config);
}
