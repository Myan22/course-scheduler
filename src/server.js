import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { extname, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { createSchema, DB_PATH, TERMS } from "./db.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(__dirname, "..", "web");
const PORT = process.env.PORT ? Number(process.env.PORT) : 4321;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

const FILTER_PREFERENCE_KEY = "filters";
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

const SCHEDULE_PREFERENCE_KEY = "schedule";
const DEFAULT_SCHEDULE_DAYS = {
  monday: true,
  tuesday: true,
  wednesday: true,
  thursday: true,
  friday: true,
};
const DEFAULT_SCHEDULE = {
  classesPerTerm: 5,
  days: { ...DEFAULT_SCHEDULE_DAYS },
  minGap: 0,
  openOnly: false,
  perCourse: {},
};
const VALID_SCHEDULE_PINS = new Set(["auto", "fall", "spring"]);

// Builds the nested course -> sections -> meetings payload from the DB.
function loadCourses() {
  const db = new Database(DB_PATH, { readonly: true });
  try {
    const courses = db
      .prepare(
        `SELECT course_code, course_name, course_faculty, course_level, section,
                units, hours, description, notes, prereq_coreq,
                has_fall_2026, has_spring_2027, fall_2026_link, spring_2027_link
         FROM courses ORDER BY course_code`
      )
      .all();

    const sections = db
      .prepare(
        `SELECT crn, term, course_code, sequence, schedule_type,
                instructional_method, campus, enrollment, max_enrollment,
                seats_available, open_section, instructors
         FROM sections ORDER BY sequence`
      )
      .all();

    const meetings = db
      .prepare(
        `SELECT crn, term, begin_time, end_time, monday, tuesday, wednesday,
                thursday, friday, saturday, sunday, building, building_desc, room,
                start_date, end_date
         FROM meetings`
      )
      .all();

    const termKeyByCode = Object.fromEntries(TERMS.map((t) => [t.code, t.key]));

    // Index meetings by "crn|term".
    const meetingsBySection = new Map();
    for (const m of meetings) {
      const key = `${m.crn}|${m.term}`;
      if (!meetingsBySection.has(key)) meetingsBySection.set(key, []);
      meetingsBySection.get(key).push(m);
    }

    // Index sections by course_code, split by term key.
    const sectionsByCourse = new Map();
    for (const s of sections) {
      const termKey = termKeyByCode[s.term];
      if (!termKey) continue;
      s.meetings = meetingsBySection.get(`${s.crn}|${s.term}`) || [];
      if (!sectionsByCourse.has(s.course_code)) sectionsByCourse.set(s.course_code, {});
      const bucket = sectionsByCourse.get(s.course_code);
      (bucket[termKey] ||= []).push(s);
    }

    for (const c of courses) {
      const bucket = sectionsByCourse.get(c.course_code) || {};
      c.sections = {};
      for (const t of TERMS) c.sections[t.key] = bucket[t.key] || [];
      // Derive the has-classes flags from the actual loaded sections so the
      // Yes/No column can never drift out of sync with the expanded view.
      c.has_fall_2026 = c.sections.fall_2026.length > 0 ? 1 : 0;
      c.has_spring_2027 = c.sections.spring_2027.length > 0 ? 1 : 0;
    }

    return courses;
  } finally {
    db.close();
  }
}

function normalizeStringList(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item) => typeof item === "string" && item.length <= 40))];
}

function normalizeFilterPreferences(value) {
  const raw = value && typeof value === "object" ? value : {};
  return {
    search: typeof raw.search === "string" ? raw.search.slice(0, 200) : DEFAULT_FILTERS.search,
    faculties: normalizeStringList(raw.faculties),
    levels: Array.isArray(raw.levels)
      ? [...new Set(raw.levels.map(Number).filter((level) => level === 1 || level === 2))]
      : DEFAULT_FILTERS.levels,
    hasFall: Boolean(raw.hasFall),
    hasSpring: Boolean(raw.hasSpring),
    prereq: VALID_PREREQ_FILTERS.has(raw.prereq) ? raw.prereq : DEFAULT_FILTERS.prereq,
    openOnly: Boolean(raw.openOnly),
  };
}

function loadFilterPreferences() {
  const db = new Database(DB_PATH);
  try {
    createSchema(db);
    const row = db
      .prepare(`SELECT value FROM preferences WHERE key = ?`)
      .get(FILTER_PREFERENCE_KEY);
    if (!row) return { ...DEFAULT_FILTERS };
    return normalizeFilterPreferences(JSON.parse(row.value));
  } finally {
    db.close();
  }
}

function saveFilterPreferences(filters) {
  const normalized = normalizeFilterPreferences(filters);
  const db = new Database(DB_PATH);
  try {
    createSchema(db);
    db.prepare(
      `INSERT INTO preferences (key, value, updated_at)
       VALUES (?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = CURRENT_TIMESTAMP`
    ).run(FILTER_PREFERENCE_KEY, JSON.stringify(normalized));
    return normalized;
  } finally {
    db.close();
  }
}

function normalizeScheduleDays(value) {
  const raw = value && typeof value === "object" ? value : {};
  const days = {};
  for (const day of Object.keys(DEFAULT_SCHEDULE_DAYS)) {
    days[day] = day in raw ? Boolean(raw[day]) : DEFAULT_SCHEDULE_DAYS[day];
  }
  return days;
}

function normalizeSchedulePerCourse(value) {
  const raw = value && typeof value === "object" ? value : {};
  const perCourse = {};
  for (const [code, entry] of Object.entries(raw)) {
    if (typeof code !== "string" || code.length > 40) continue;
    const item = entry && typeof entry === "object" ? entry : {};
    const padding =
      item.padding === null || item.padding === undefined || item.padding === ""
        ? null
        : Number.isFinite(Number(item.padding))
          ? Number(item.padding)
          : null;
    const pin = VALID_SCHEDULE_PINS.has(item.pin) ? item.pin : "auto";
    perCourse[code] = { padding, pin };
  }
  return perCourse;
}

function normalizeSchedulePreferences(value) {
  const raw = value && typeof value === "object" ? value : {};
  const classesPerTerm = Number(raw.classesPerTerm);
  const minGap = Number(raw.minGap);
  return {
    classesPerTerm:
      Number.isFinite(classesPerTerm) && classesPerTerm >= 0
        ? Math.floor(classesPerTerm)
        : DEFAULT_SCHEDULE.classesPerTerm,
    days: normalizeScheduleDays(raw.days),
    minGap: Number.isFinite(minGap) ? Math.floor(minGap) : DEFAULT_SCHEDULE.minGap,
    openOnly: Boolean(raw.openOnly),
    perCourse: normalizeSchedulePerCourse(raw.perCourse),
  };
}

function loadSchedulePreferences() {
  const db = new Database(DB_PATH);
  try {
    createSchema(db);
    const row = db
      .prepare(`SELECT value FROM preferences WHERE key = ?`)
      .get(SCHEDULE_PREFERENCE_KEY);
    if (!row) return normalizeSchedulePreferences(DEFAULT_SCHEDULE);
    return normalizeSchedulePreferences(JSON.parse(row.value));
  } finally {
    db.close();
  }
}

function saveSchedulePreferences(schedule) {
  const normalized = normalizeSchedulePreferences(schedule);
  const db = new Database(DB_PATH);
  try {
    createSchema(db);
    db.prepare(
      `INSERT INTO preferences (key, value, updated_at)
       VALUES (?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = CURRENT_TIMESTAMP`
    ).run(SCHEDULE_PREFERENCE_KEY, JSON.stringify(normalized));
    return normalized;
  } finally {
    db.close();
  }
}

async function readJson(req) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 100_000) throw new Error("Request body too large");
  }
  return body ? JSON.parse(body) : {};
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { "Content-Type": MIME[".json"] });
  res.end(body);
}

async function serveStatic(res, urlPath) {
  const file = urlPath === "/" ? "index.html" : urlPath.replace(/^\//, "");
  const full = join(WEB_DIR, file);
  // Prevent path traversal outside web/.
  if (!full.startsWith(WEB_DIR)) {
    res.writeHead(403).end("Forbidden");
    return;
  }
  try {
    const content = await readFile(full);
    res.writeHead(200, { "Content-Type": MIME[extname(full)] || "application/octet-stream" });
    res.end(content);
  } catch {
    res.writeHead(404).end("Not found");
  }
}

const server = createServer(async (req, res) => {
  const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);

  if (urlPath === "/api/preferences/filters") {
    if (!existsSync(DB_PATH)) {
      return sendJson(res, 503, {
        error: `Database not found at ${DB_PATH}. Run "npm run build" first.`,
      });
    }
    try {
      if (req.method === "GET") {
        return sendJson(res, 200, { filters: loadFilterPreferences() });
      }
      if (req.method === "PUT") {
        const body = await readJson(req);
        return sendJson(res, 200, { filters: saveFilterPreferences(body.filters) });
      }
      return sendJson(res, 405, { error: "Method not allowed" });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (urlPath === "/api/preferences/schedule") {
    if (!existsSync(DB_PATH)) {
      return sendJson(res, 503, {
        error: `Database not found at ${DB_PATH}. Run "npm run build" first.`,
      });
    }
    try {
      if (req.method === "GET") {
        return sendJson(res, 200, { schedule: loadSchedulePreferences() });
      }
      if (req.method === "PUT") {
        const body = await readJson(req);
        return sendJson(res, 200, { schedule: saveSchedulePreferences(body.schedule) });
      }
      return sendJson(res, 405, { error: "Method not allowed" });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (urlPath === "/api/locations") {
    try {
      const raw = await readFile(join(__dirname, "..", "locations.json"), "utf8");
      return sendJson(res, 200, JSON.parse(raw));
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  }

  if (urlPath === "/api/courses") {
    if (!existsSync(DB_PATH)) {
      return sendJson(res, 503, {
        error: `Database not found at ${DB_PATH}. Run "npm run build" first.`,
      });
    }
    try {
      return sendJson(res, 200, {
        terms: TERMS,
        courses: loadCourses(),
      });
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  }

  return serveStatic(res, urlPath);
});

server.listen(PORT, () => {
  console.log(`Course browser running at http://localhost:${PORT}`);
  if (!existsSync(DB_PATH)) {
    console.log(`Note: ${DB_PATH} not found yet. Run "npm run build" to populate it.`);
  }
});
