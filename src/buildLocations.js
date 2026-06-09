// Pulls the unique class locations (buildings) out of the scraped schedule DB
// into locations.json, a hand-curated registry of static data about each place
// classes are held (official name, coordinates, address, ...).
//
// Banner only exposes a numeric building code per meeting (e.g. "219") with no
// usable description, so the building code is the location's identity. The rest
// is public static data we fill in over time.
//
// Re-running is safe and idempotent for curated work: values you've filled in
// are preserved, only the data-derived fields (campus) are refreshed, and any
// newly seen buildings are appended as blank stubs.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import Database from "better-sqlite3";
import { DB_PATH } from "./db.js";

const OUTPUT = process.argv[2] || "locations.json";

// Curated fields: created blank for new locations and never overwritten by a
// pull, so re-running can't clobber data you've already filled in by hand.
const CURATED_DEFAULTS = {
  name: "",
  short_name: "",
  address: "",
  latitude: null,
  longitude: null,
  coords_source: "", // provenance of latitude/longitude (see geocodeLocations.js)
  notes: "",
};

// Carries over only the known curated fields from a prior entry, defaulting any
// that are missing. Keeps the output shape stable regardless of the input.
function curatedFrom(prev = {}) {
  const out = {};
  for (const [key, fallback] of Object.entries(CURATED_DEFAULTS)) {
    out[key] = prev[key] !== undefined ? prev[key] : fallback;
  }
  return out;
}

// Distinct building codes seen in any meeting, with the campus(es) they appear
// under. The campus lives on the section, so we join meetings -> sections.
function pullLocations(db) {
  const rows = db
    .prepare(
      `SELECT m.building AS code,
              GROUP_CONCAT(DISTINCT s.campus) AS campuses
       FROM meetings m
       LEFT JOIN sections s ON s.crn = m.crn AND s.term = m.term
       WHERE m.building IS NOT NULL AND length(m.building) > 0
       GROUP BY m.building`
    )
    .all();

  return rows.map((r) => ({
    code: r.code,
    campuses: (r.campuses || "")
      .split(",")
      .map((c) => c.trim())
      .filter(Boolean)
      .sort(),
  }));
}

// Numeric codes first (in numeric order), then anything non-numeric (e.g. FLD).
function compareCodes(a, b) {
  const na = Number(a);
  const nb = Number(b);
  const aNum = Number.isFinite(na);
  const bNum = Number.isFinite(nb);
  if (aNum && bNum) return na - nb;
  if (aNum) return -1;
  if (bNum) return 1;
  return a.localeCompare(b);
}

function loadExisting(path) {
  if (!existsSync(path)) return new Map();
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    const list = Array.isArray(parsed) ? parsed : parsed.locations || [];
    return new Map(list.filter((l) => l && l.code).map((l) => [l.code, l]));
  } catch (err) {
    throw new Error(`Could not parse existing ${path}: ${err.message}`);
  }
}

function main() {
  if (!existsSync(DB_PATH)) {
    console.error(`Database not found at ${DB_PATH}. Run "npm run build" first.`);
    process.exit(1);
  }

  const db = new Database(DB_PATH, { readonly: true });
  let pulled;
  try {
    pulled = pullLocations(db);
  } finally {
    db.close();
  }

  const existing = loadExisting(OUTPUT);
  let added = 0;

  // Merge: keep curated fields from existing entries, refresh derived fields.
  // Both new and existing entries are rebuilt to the same field order/shape.
  const merged = new Map(existing);
  for (const loc of pulled) {
    const prev = merged.get(loc.code);
    if (!prev) added++;
    const curated = curatedFrom(prev);
    merged.set(loc.code, {
      code: loc.code,
      campuses: loc.campuses,
      ...curated,
    });
  }

  const locations = [...merged.values()].sort((a, b) => compareCodes(a.code, b.code));

  const payload = {
    source: `${DB_PATH} (meetings.building)`,
    generatedAt: new Date().toISOString(),
    count: locations.length,
    locations,
  };

  writeFileSync(OUTPUT, JSON.stringify(payload, null, 2) + "\n", "utf8");
  console.log(
    `Wrote ${locations.length} locations to ${OUTPUT}` +
      (added ? ` (${added} new)` : "") +
      `. Curated fields left untouched.`
  );
}

main();
