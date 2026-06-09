"use strict";

// Two-bin (Fall / Spring) star-weighted schedule solver.
//
// Consumes the config object produced by `gatherScheduleConfig()` in
// web/schedule.js:
//   { classesPerTerm, days, minGap, openOnly, perCourse, terms, courses, stars }
// and lays the starred courses into one bin per term, honoring capacity,
// pins, time conflicts (with per-course / global padding) and the open-only
// filter. It returns the placed sections per term plus an `unplaced` tray.
//
// Placement priority:
//   1. Pinned courses (forced into their term).
//   2. Non-pinned 5-star courses (mandatory).
//   3. Remaining non-pinned courses by descending star.
// Within a priority group the lower course number wins a contested slot.
//
// The search is a small depth-first backtracking pass: each course is tried
// against its feasible (term, section) candidates in preference order, then a
// "skip" branch. Because options are explored placement-first in priority
// order, the first complete assignment is the greedy result; backtracking only
// kicks in when a greedy choice would strand a higher-priority / mandatory
// course. Scale is tiny (~dozens of courses, a few sections, two bins), so an
// exhaustive-with-pruning search is comfortably fast.

const WEEKDAY_KEYS = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
];

const PIN_AUTO = "auto";
const MANDATORY_RATING = 5;
// Safety valve so a pathological input can never hang the page.
const NODE_BUDGET = 300000;

// "1330" -> 810 (minutes since midnight); null when not a valid HHMM string.
export function toMinutes(hhmm) {
  if (typeof hhmm !== "string" || hhmm.length !== 4) return null;
  const h = Number(hhmm.slice(0, 2));
  const m = Number(hhmm.slice(2));
  if (!Number.isInteger(h) || !Number.isInteger(m)) return null;
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

function meetingDayKeys(meeting) {
  return WEEKDAY_KEYS.filter((d) => meeting[d]);
}

// Leading integer of a course code ("CSC110" -> 110) for tie-breaking; codes
// with no number sort last.
function courseNumber(code) {
  const match = String(code || "").match(/\d+/);
  return match ? Number(match[0]) : Number.POSITIVE_INFINITY;
}

export function paddingFor(code, perCourse, minGap) {
  const entry = perCourse && perCourse[code];
  const padding = entry && entry.padding;
  return Number.isFinite(padding) ? padding : minGap;
}

// Translates a section's meetings into day-positioned blocks, or reports why
// the section can't sit on the grid for this config.
//   { ok: true, blocks: [{day, start, end}] }
//   { ok: false, code: "offday" | "tba" }
// A meeting with no day flags is treated as fully-TBA and contributes no block
// (it neither places on the grid nor conflicts); a section made only of such
// meetings yields an empty block list and can still occupy a capacity slot.
export function sectionToBlocks(section, daySet) {
  const blocks = [];
  for (const m of section.meetings || []) {
    const days = meetingDayKeys(m);
    if (days.length === 0) continue; // fully TBA meeting: no grid footprint
    for (const d of days) {
      if (!daySet.has(d)) return { ok: false, code: "offday" };
    }
    const start = toMinutes(m.begin_time);
    const end = toMinutes(m.end_time);
    if (start === null || end === null || end <= start) {
      return { ok: false, code: "tba" };
    }
    for (const d of days) blocks.push({ day: d, start, end });
  }
  return { ok: true, blocks };
}

// Two block sets conflict when any same-day pair lacks `gap` minutes of
// separation. `gap` may be negative (configured overlap tolerance).
export function blocksConflict(blocksA, blocksB, gap) {
  for (const a of blocksA) {
    for (const b of blocksB) {
      if (a.day !== b.day) continue;
      if (a.end + gap <= b.start || b.end + gap <= a.start) continue;
      return true;
    }
  }
  return false;
}

// Earliest start across a placement's blocks (Infinity for TBA-only).
export function earliestStart(blocks) {
  let min = Number.POSITIVE_INFINITY;
  for (const b of blocks) if (b.start < min) min = b.start;
  return min;
}

// Builds the static (config-only) candidate analysis for one starred course:
// the feasible (term, section) placements plus enough rejection bookkeeping to
// explain an eventual failure.
function analyzeCourse(course, ctx) {
  const { termKeys, daySet, openOnly, perCourse, minGap } = ctx;
  const code = course.course_code;
  const pin = perCourse[code]?.pin;
  const pinned = !!pin && pin !== PIN_AUTO && termKeys.includes(pin);
  const allowedTerms = pinned ? [pin] : termKeys;

  const offeredTermsAll = termKeys.filter(
    (t) => (course.sections[t] || []).length > 0
  );
  const offeredAllowed = allowedTerms.filter(
    (t) => (course.sections[t] || []).length > 0
  );

  const pad = paddingFor(code, perCourse, minGap);
  const candidates = [];
  const rejected = { closed: 0, offday: 0, tba: 0, total: 0 };

  for (const termKey of allowedTerms) {
    for (const section of course.sections[termKey] || []) {
      rejected.total += 1;
      if (openOnly && !section.open_section) {
        rejected.closed += 1;
        continue;
      }
      const result = sectionToBlocks(section, daySet);
      if (!result.ok) {
        rejected[result.code] += 1;
        continue;
      }
      candidates.push({
        termKey,
        section,
        blocks: result.blocks,
        start: earliestStart(result.blocks),
      });
    }
  }

  // Prefer compact, earlier sections within a course's candidate list so the
  // greedy pass favors tidy timetables; term balancing happens at decision
  // time using live remaining capacity.
  candidates.sort(
    (a, b) =>
      a.start - b.start ||
      String(a.section.sequence || "").localeCompare(String(b.section.sequence || ""))
  );

  return {
    code,
    name: course.course_name || "",
    rating: ctx.stars[code] || 0,
    pin,
    pinned,
    mandatory: (ctx.stars[code] || 0) >= MANDATORY_RATING,
    allowedTerms,
    offeredTermsAll,
    offeredAllowed,
    pad,
    candidates,
    rejected,
  };
}

// Priority comparator: pinned first, then mandatory (5-star), then descending
// star, then lower course number, then code for stability.
function byPriority(a, b) {
  const rank = (c) => (c.pinned ? 0 : c.mandatory ? 1 : 2);
  return (
    rank(a) - rank(b) ||
    b.rating - a.rating ||
    courseNumber(a.code) - courseNumber(b.code) ||
    String(a.code).localeCompare(String(b.code))
  );
}

// Compares two complete assignments; returns true when `cand` is strictly
// better than `best` (more mandatory placed, then higher star sum, then more
// courses placed). Equal assignments keep the incumbent (first found wins,
// which preserves the lower-course-number / greedy preference).
function isBetter(cand, best) {
  if (!best) return true;
  if (cand.mandatoryPlaced !== best.mandatoryPlaced) {
    return cand.mandatoryPlaced > best.mandatoryPlaced;
  }
  if (cand.starSum !== best.starSum) return cand.starSum > best.starSum;
  return cand.placed.length > best.placed.length;
}

export function solveSchedule(config) {
  const cfg = config && typeof config === "object" ? config : {};
  const terms = Array.isArray(cfg.terms) ? cfg.terms : [];
  const termKeys = terms.map((t) => t.key);
  const courses = Array.isArray(cfg.courses) ? cfg.courses : [];
  const stars = cfg.stars && typeof cfg.stars === "object" ? cfg.stars : {};
  const perCourse =
    cfg.perCourse && typeof cfg.perCourse === "object" ? cfg.perCourse : {};
  const minGap = Number.isFinite(cfg.minGap) ? cfg.minGap : 0;
  const openOnly = !!cfg.openOnly;
  const capacity = Number.isFinite(cfg.classesPerTerm)
    ? Math.max(0, Math.round(cfg.classesPerTerm))
    : 0;
  const daySet = new Set(
    (Array.isArray(cfg.days) ? cfg.days : []).filter((d) => WEEKDAY_KEYS.includes(d))
  );

  const emptyResult = () => {
    const byTerm = {};
    for (const t of termKeys) byTerm[t] = [];
    return {
      byTerm,
      fall: byTerm[termKeys[0]] || [],
      spring: byTerm[termKeys[1]] || [],
      unplaced: [],
      terms: termKeys,
      capacity,
    };
  };

  const ctx = { termKeys, daySet, openOnly, perCourse, minGap, stars };

  // Only starred courses participate.
  const selected = courses
    .filter((c) => (stars[c.course_code] || 0) > 0)
    .map((c) => analyzeCourse(c, ctx));

  if (!selected.length || !termKeys.length) return emptyResult();

  selected.sort(byPriority);

  const totalMandatory = selected.filter((c) => c.mandatory).length;
  // Remaining mandatory at or after each index (for branch-and-bound pruning).
  const mandatoryAtOrAfter = new Array(selected.length + 1).fill(0);
  for (let i = selected.length - 1; i >= 0; i--) {
    mandatoryAtOrAfter[i] =
      mandatoryAtOrAfter[i + 1] + (selected[i].mandatory ? 1 : 0);
  }

  const termCount = {};
  for (const t of termKeys) termCount[t] = 0;

  const stack = []; // live placements during the search
  let best = null;
  let nodes = 0;

  const snapshot = () => ({
    mandatoryPlaced: stack.filter((p) => p.mandatory).length,
    starSum: stack.reduce((sum, p) => sum + p.rating, 0),
    placed: stack.map((p) => ({ ...p })),
  });

  // Feasible candidate options for `course` given the current placements,
  // ordered to prefer the term with more free capacity (balances the bins).
  const optionsFor = (course) => {
    const gapWith = (otherPad) => Math.max(course.pad, otherPad);
    const options = [];
    for (const cand of course.candidates) {
      if (termCount[cand.termKey] >= capacity) continue;
      const conflict = stack.some((p) =>
        blocksConflict(cand.blocks, p.blocks, gapWith(p.pad))
      );
      if (conflict) continue;
      options.push(cand);
    }
    options.sort(
      (a, b) =>
        capacity -
        termCount[a.termKey] -
        (capacity - termCount[b.termKey]) ||
        a.start - b.start
    );
    return options;
  };

  const place = (course, cand) => {
    termCount[cand.termKey] += 1;
    stack.push({
      code: course.code,
      name: course.name,
      rating: course.rating,
      pinned: course.pinned,
      mandatory: course.mandatory,
      termKey: cand.termKey,
      section: cand.section,
      meetings: cand.section.meetings || [],
      blocks: cand.blocks,
      pad: course.pad,
    });
  };

  const unplace = (cand) => {
    termCount[cand.termKey] -= 1;
    stack.pop();
  };

  const allTermsFull = () => termKeys.every((t) => termCount[t] >= capacity);

  const recurse = (idx) => {
    if (nodes++ > NODE_BUDGET) return;

    if (idx >= selected.length) {
      const snap = snapshot();
      if (isBetter(snap, best)) best = snap;
      return;
    }

    // Optimistic bound: even placing every remaining mandatory course, can we
    // beat the incumbent's mandatory count? If not, prune.
    if (best) {
      const placedMandatory = stack.filter((p) => p.mandatory).length;
      if (placedMandatory + mandatoryAtOrAfter[idx] < best.mandatoryPlaced) {
        return;
      }
    }

    const course = selected[idx];

    // Once both bins are full nothing else can be placed: skip the rest.
    if (!allTermsFull()) {
      for (const cand of optionsFor(course)) {
        place(course, cand);
        recurse(idx + 1);
        unplace(cand);
        if (nodes > NODE_BUDGET) return;
      }
    }

    // "Skip this course" branch (explored after placements so greedy wins).
    recurse(idx + 1);
  };

  recurse(0);

  if (!best) best = { placed: [] };

  // --- assemble result ----------------------------------------------------

  const placedByCode = new Map(best.placed.map((p) => [p.code, p]));

  const finalTermCount = {};
  for (const t of termKeys) finalTermCount[t] = 0;
  for (const p of best.placed) finalTermCount[p.termKey] += 1;

  const byTerm = {};
  for (const t of termKeys) byTerm[t] = [];
  for (const p of best.placed) byTerm[p.termKey].push(p);
  for (const t of termKeys) {
    byTerm[t].sort(
      (a, b) =>
        earliestStart(a.blocks) - earliestStart(b.blocks) ||
        courseNumber(a.code) - courseNumber(b.code) ||
        String(a.code).localeCompare(String(b.code))
    );
  }

  const unplaced = selected
    .filter((c) => !placedByCode.has(c.code))
    .map((c) => ({ code: c.code, name: c.name, reason: reasonFor(c, finalTermCount, capacity) }));

  return {
    byTerm,
    fall: byTerm[termKeys[0]] || [],
    spring: byTerm[termKeys[1]] || [],
    unplaced,
    terms: termKeys,
    capacity,
  };
}

// Human-readable explanation for why a starred course was left out.
function reasonFor(course, finalTermCount, capacity) {
  if (!course.offeredTermsAll.length) {
    return "Not offered in any scheduled term";
  }
  if (course.pinned && !course.offeredAllowed.length) {
    return "Not offered in its pinned term";
  }
  if (!course.candidates.length) {
    const { closed, offday, tba, total } = course.rejected;
    if (total > 0 && tba === total) {
      return "Only TBA sections (no fixed meeting time)";
    }
    if (closed > 0 && offday === 0 && tba === 0) {
      return "No open sections";
    }
    if (closed > 0) {
      return "No open sections fit the selected days";
    }
    return "No sections fit the selected days";
  }
  // Only the terms the course can actually land in matter for the cap vs.
  // conflict distinction.
  const candidateTerms = new Set(course.candidates.map((c) => c.termKey));
  const hasCapacity = [...candidateTerms].some(
    (t) => (finalTermCount[t] || 0) < capacity
  );
  if (!hasCapacity) {
    return "Term full (classes-per-term cap reached)";
  }
  return "Time conflict with higher-priority courses";
}
