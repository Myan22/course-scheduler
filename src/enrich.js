// Crawls each course in courses1and2.csv via UVic's Kuali JSON API and writes
// courses1and2_enriched.csv with extra columns:
//   description, units, hours, notes, prereq_coreq, fall_2026_link, spring_2027_link
//
// The UVic calendar is a Kuali single-page app, so the rendered HTML has no
// course data. Each course's data comes from:
//   https://uvic.kuali.co/api/v1/catalog/course/<catalogId>/<pid>
// where <pid> is embedded in every CSV `link` (e.g. .../#/courses/Sk6kh_am4?...).

import { readFileSync, writeFileSync } from "node:fs";
import { parse } from "csv-parse/sync";

const CATALOG_ID = "69bd9d92e76504efd3e57c74";
const API_BASE = `https://uvic.kuali.co/api/v1/catalog/course/${CATALOG_ID}`;
const INPUT = "courses1and2.csv";
const OUTPUT = "courses1and2_enriched.csv";
const CONCURRENCY = 8;

// Term codes for the two timetables we build links for (YYYY + MM; 09=Fall, 01=Spring).
const FALL_2026_TERM = "202609";
const SPRING_2027_TERM = "202701";

const NEW_COLUMNS = [
  "description",
  "units",
  "hours",
  "notes",
  "prereq_coreq",
  "fall_2026_link",
  "spring_2027_link",
];

// --- pid extraction -------------------------------------------------------

function extractPid(link) {
  if (!link) return null;
  const match = link.match(/#\/courses\/([^?/&]+)/);
  return match ? match[1] : null;
}

// --- HTML -> readable plain text -----------------------------------------

const ENTITIES = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&#160;": " ",
  "&nbsp;": " ",
};

function htmlToText(html) {
  if (!html) return "";
  let text = String(html);
  // List items become "; " separated entries for readability.
  text = text.replace(/<\/li>\s*<li[^>]*>/gi, "; ");
  text = text.replace(/<li[^>]*>/gi, "");
  text = text.replace(/<\/li>/gi, "");
  // Block boundaries become spaces so words don't run together.
  text = text.replace(/<\/(p|div|ul|ol|br)[^>]*>/gi, " ");
  text = text.replace(/<br\s*\/?>(?=)/gi, " ");
  // Drop all remaining tags.
  text = text.replace(/<[^>]+>/g, "");
  // Decode common entities, then numeric entities.
  for (const [entity, char] of Object.entries(ENTITIES)) {
    text = text.split(entity).join(char);
  }
  text = text.replace(/&#(\d+);/g, (_, code) =>
    String.fromCodePoint(Number(code))
  );
  // Collapse whitespace and tidy up stray separators.
  text = text.replace(/\s+/g, " ").trim();
  text = text.replace(/^;\s*/, "").replace(/;\s*$/, "").trim();
  return text;
}

// --- units helper ---------------------------------------------------------

function formatUnits(credits) {
  if (!credits) return "";
  if (credits.value != null && credits.value !== "") return String(credits.value);
  const range = credits.credits;
  if (range && range.min != null) {
    if (range.max != null && range.max !== range.min) {
      return `${range.min}-${range.max}`;
    }
    return String(range.min);
  }
  return "";
}

// --- schedule (Banner timetable) links ------------------------------------

function scheduleLink(term, subject, courseNumber) {
  if (!subject || !courseNumber) return "";
  const params = new URLSearchParams({
    term,
    txt_subject: subject,
    txt_courseNumber: courseNumber,
  });
  return `https://banner.uvic.ca/StudentRegistrationSsb/ssb/classSearch/classSearch?${params.toString()}`;
}

// --- fetching with retry --------------------------------------------------

async function fetchCourse(pid, { retries = 3 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(`${API_BASE}/${pid}`, {
        headers: { Accept: "application/json" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        const delay = 300 * 2 ** attempt;
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }
  throw lastErr;
}

// --- CSV writing ----------------------------------------------------------

function csvCell(value) {
  const s = value == null ? "" : String(value);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function toCsv(headers, rows) {
  const lines = [headers.map(csvCell).join(",")];
  for (const row of rows) {
    lines.push(headers.map((h) => csvCell(row[h])).join(","));
  }
  return lines.join("\n") + "\n";
}

// --- concurrency pool -----------------------------------------------------

async function runPool(items, worker, concurrency) {
  let index = 0;
  let done = 0;
  const total = items.length;
  async function next() {
    while (index < items.length) {
      const current = index++;
      await worker(items[current], current);
      done++;
      if (done % 50 === 0 || done === total) {
        console.log(`  processed ${done}/${total}`);
      }
    }
  }
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, next);
  await Promise.all(runners);
}

// --- main -----------------------------------------------------------------

async function main() {
  const raw = readFileSync(INPUT, "utf8");
  const rows = parse(raw, { columns: true, skip_empty_lines: true, trim: true });
  console.log(`Loaded ${rows.length} courses from ${INPUT}.`);

  const sourceHeaders = rows.length > 0 ? Object.keys(rows[0]) : [];
  const headers = [...sourceHeaders, ...NEW_COLUMNS.filter((c) => !sourceHeaders.includes(c))];

  let failures = 0;

  await runPool(
    rows,
    async (row) => {
      for (const col of NEW_COLUMNS) {
        if (row[col] === undefined) row[col] = "";
      }

      row.fall_2026_link = scheduleLink(
        FALL_2026_TERM,
        row.course_faculty,
        row.course_number
      );
      row.spring_2027_link = scheduleLink(
        SPRING_2027_TERM,
        row.course_faculty,
        row.course_number
      );

      const pid = extractPid(row.link);
      if (!pid) {
        failures++;
        console.warn(`  no pid for ${row.course_code || row.link}`);
        return;
      }

      try {
        const data = await fetchCourse(pid);
        row.description = htmlToText(data.description);
        row.units = formatUnits(data.credits);
        row.hours = data.hoursCatalogText ?? "";
        row.notes = htmlToText(data.supplementalNotes);
        row.prereq_coreq = htmlToText(data.preAndCorequisites);
      } catch (err) {
        failures++;
        console.warn(`  failed ${row.course_code || pid}: ${err.message}`);
      }
    },
    CONCURRENCY
  );

  writeFileSync(OUTPUT, toCsv(headers, rows), "utf8");
  console.log(
    `Wrote ${rows.length} rows to ${OUTPUT}${
      failures ? ` (${failures} lookups failed/missing)` : ""
    }.`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
