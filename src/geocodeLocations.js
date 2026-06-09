// Fills in latitude/longitude (and short_name) for each entry in locations.json
// by cross-referencing two public sources of UVic building geodata:
//
//   1. ArcGIS  (authoritative): UVic Facilities Management's "UVic_Buildings_FM"
//      feature layer, which backs UVic's official campus map experience. It
//      carries a `BuildingNumber` that matches Banner's numeric building code
//      (our location `code`), plus a `BuildingCode` abbreviation (e.g. CLE) and
//      polygon footprints. We use the area-weighted polygon centroid.
//
//   2. OpenStreetMap (cross-check / fallback): named building footprints in the
//      campus bounding box via the Overpass API. Used to sanity-check the
//      ArcGIS coordinate (flagging large disagreements) and as a fallback for
//      any code ArcGIS doesn't cover.
//
// Matching is by identity: location `code` == ArcGIS `BuildingNumber`. This is
// the most accurate, machine-readable source we can get without an API key.
//
// Re-running is safe: only the coordinate fields are filled. A curated
// short_name is never clobbered, and unmatched codes (e.g. FLD) are left null.
//
// Usage:
//   node src/geocodeLocations.js [output.json] [--dry-run]

import { existsSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const OUTPUT = args.find((a) => !a.startsWith("--")) || "locations.json";

// UVic Facilities Management official buildings layer (polygons + codes).
const ARCGIS_QUERY =
  "https://services2.arcgis.com/qRqOFxxnwUHOSocZ/arcgis/rest/services/Buildings_Training_3/FeatureServer/0/query" +
  "?where=1%3D1&outFields=name,disp_name,BuildingCode,BuildingNumber,BuildingType&returnGeometry=true&outSR=4326&f=geojson";

const OVERPASS_URL = "https://overpass-api.de/api/interpreter";
// Bounding box around the Gordon Head campus: south, west, north, east.
const BBOX = [48.456, -123.322, 48.471, -123.301];
const OVERPASS_QUERY =
  `[out:json][timeout:50];(` +
  `way["building"](${BBOX.join(",")});` +
  `relation["building"](${BBOX.join(",")});` +
  `);out center tags;`;

// Cross-check tolerance: if ArcGIS and OSM disagree by more than this, flag it.
const CROSS_CHECK_WARN_M = 150;
const COORD_DECIMALS = 6;

// Canonical curated field order, kept in sync with src/buildLocations.js so the
// two scripts produce an identical shape and don't churn the file.
const CURATED_ORDER = [
  "name",
  "short_name",
  "address",
  "latitude",
  "longitude",
  "coords_source",
  "notes",
];

async function fetchJson(url, { method = "GET", body, timeoutMs = 60000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      body,
      headers: {
        // Overpass/OSM etiquette: identify the client, or it answers 406.
        "User-Agent": "uvic-schedule-builder/0.1 (locations geocoder)",
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      },
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// Area-weighted centroid of a closed ring of [lon, lat] pairs (shoelace).
// Falls back to the simple vertex average for degenerate (zero-area) rings.
function ringCentroid(ring) {
  let area = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const [x0, y0] = ring[i];
    const [x1, y1] = ring[i + 1];
    const cross = x0 * y1 - x1 * y0;
    area += cross;
    cx += (x0 + x1) * cross;
    cy += (y0 + y1) * cross;
  }
  if (area === 0) {
    const avg = ring.reduce((a, [x, y]) => [a[0] + x, a[1] + y], [0, 0]);
    return [avg[0] / ring.length, avg[1] / ring.length];
  }
  area *= 0.5;
  return [cx / (6 * area), cy / (6 * area)];
}

// Centroid of a GeoJSON Polygon/MultiPolygon as { lat, lon }, or null.
function geometryCentroid(geom) {
  if (!geom || !geom.coordinates) return null;
  let ring = null;
  if (geom.type === "Polygon") ring = geom.coordinates[0];
  else if (geom.type === "MultiPolygon") {
    // Use the outer ring of the largest sub-polygon by absolute shoelace area.
    let best = null;
    let bestArea = -1;
    for (const poly of geom.coordinates) {
      const r = poly[0];
      let a = 0;
      for (let i = 0; i < r.length - 1; i++) a += r[i][0] * r[i + 1][1] - r[i + 1][0] * r[i][1];
      a = Math.abs(a);
      if (a > bestArea) {
        bestArea = a;
        best = r;
      }
    }
    ring = best;
  }
  if (!ring || ring.length < 3) return null;
  const [lon, lat] = ringCentroid(ring);
  return { lat, lon };
}

// Great-circle distance in metres.
function haversine(aLat, aLon, bLat, bLon) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLon = toRad(bLon - aLon);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

const round = (n) => Number(n.toFixed(COORD_DECIMALS));

// Normalise a building name for fuzzy matching against OSM (which uses its own
// labels): lowercase, strip diacritics/punctuation and noise words.
function normName(s) {
  return (s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(building|complex|centre|center|the|of|for)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Index the authoritative ArcGIS layer by BuildingNumber -> centroid + codes.
async function loadArcgis() {
  const gj = await fetchJson(ARCGIS_QUERY, { timeoutMs: 60000 });
  const byNumber = new Map();
  for (const f of gj.features || []) {
    const p = f.properties || {};
    const num = p.BuildingNumber == null ? null : String(p.BuildingNumber).trim();
    if (!num) continue;
    const c = geometryCentroid(f.geometry);
    if (!c) continue;
    byNumber.set(num, {
      lat: c.lat,
      lon: c.lon,
      buildingCode: (p.BuildingCode || "").trim(),
      name: (p.disp_name || p.name || "").trim(),
    });
  }
  return byNumber;
}

// Named OSM buildings in the campus bbox, indexed by normalised name.
async function loadOsm() {
  const data = await fetchJson(OVERPASS_URL, {
    method: "POST",
    body: "data=" + encodeURIComponent(OVERPASS_QUERY),
    timeoutMs: 60000,
  });
  const byName = new Map();
  for (const el of data.elements || []) {
    const name = el.tags && el.tags.name;
    const c = el.center || (el.lat != null ? { lat: el.lat, lon: el.lon } : null);
    if (!name || !c) continue;
    const key = normName(name);
    if (key && !byName.has(key)) byName.set(key, { name, lat: c.lat, lon: c.lon });
  }
  return byName;
}

// Best-effort OSM lookup: exact normalised match, else substring containment.
function findOsm(byName, ...candidates) {
  const keys = candidates.map(normName).filter(Boolean);
  for (const k of keys) if (byName.has(k)) return byName.get(k);
  for (const k of keys) {
    for (const [name, entry] of byName) {
      if (name.includes(k) || k.includes(name)) return entry;
    }
  }
  return null;
}

function loadPayload(path) {
  if (!existsSync(path)) {
    throw new Error(`${path} not found. Run "npm run locations" first.`);
  }
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  if (Array.isArray(parsed)) return { locations: parsed };
  return parsed;
}

// Rebuild an entry in the canonical field order, applying any updates.
function shapeEntry(loc, updates = {}) {
  const merged = { ...loc, ...updates };
  const out = { code: merged.code, campuses: merged.campuses || [] };
  for (const key of CURATED_ORDER) {
    out[key] = merged[key] !== undefined ? merged[key] : key.match(/itude$/) ? null : "";
  }
  return out;
}

async function main() {
  if (typeof fetch !== "function") {
    console.error("global fetch unavailable — Node 18+ required.");
    process.exit(1);
  }

  console.log("Fetching authoritative UVic buildings layer (ArcGIS)…");
  const arc = await loadArcgis();
  console.log(`  ${arc.size} buildings with a BuildingNumber + centroid.`);

  let osm = new Map();
  try {
    console.log("Fetching OpenStreetMap buildings (Overpass, cross-check)…");
    osm = await loadOsm();
    console.log(`  ${osm.size} named OSM buildings in the campus bbox.`);
  } catch (err) {
    console.warn(`  OSM fetch failed (${err.message}); continuing with ArcGIS only.`);
  }

  const payload = loadPayload(OUTPUT);
  const locations = payload.locations || [];

  const report = [];
  const matched = { arcgis: 0, osm: 0 };
  const unmatched = [];
  const warnings = [];

  const updated = locations.map((loc) => {
    const code = String(loc.code).trim();
    const a = arc.get(code);
    const updates = {};

    if (a) {
      updates.latitude = round(a.lat);
      updates.longitude = round(a.lon);
      updates.coords_source = "arcgis:UVic_Buildings_FM";
      if (!loc.short_name && a.buildingCode) updates.short_name = a.buildingCode;
      matched.arcgis++;

      // Cross-check against OSM by official + curated name.
      const o = findOsm(osm, a.name, loc.name);
      let crossM = null;
      if (o) {
        crossM = Math.round(haversine(a.lat, a.lon, o.lat, o.lon));
        if (crossM > CROSS_CHECK_WARN_M) {
          warnings.push(
            `code ${code} (${loc.name}): ArcGIS vs OSM differ by ${crossM} m ` +
              `(ArcGIS ${round(a.lat)},${round(a.lon)} vs OSM "${o.name}" ${round(o.lat)},${round(o.lon)})`
          );
        }
      }
      report.push({ code, name: loc.name, official: `${a.buildingCode || "?"} ${a.name}`, lat: round(a.lat), lon: round(a.lon), src: "arcgis", crossM });
      return shapeEntry(loc, updates);
    }

    // Fallback: OSM by name only.
    const o = findOsm(osm, loc.name);
    if (o) {
      updates.latitude = round(o.lat);
      updates.longitude = round(o.lon);
      updates.coords_source = "osm";
      matched.osm++;
      report.push({ code, name: loc.name, official: `(OSM) ${o.name}`, lat: round(o.lat), lon: round(o.lon), src: "osm", crossM: null });
      return shapeEntry(loc, updates);
    }

    unmatched.push(`${code} (${loc.name || "?"})`);
    return shapeEntry(loc);
  });

  // Report.
  console.log("\nResolved coordinates:");
  for (const r of report.sort((x, y) => String(x.code).localeCompare(String(y.code), undefined, { numeric: true }))) {
    const cross = r.crossM == null ? "" : `  [OSM Δ${r.crossM}m]`;
    console.log(`  ${r.code.padEnd(4)} ${String(r.lat).padEnd(10)} ${String(r.lon).padEnd(12)} ${r.src.padEnd(6)} ${r.name} → ${r.official}${cross}`);
  }
  console.log(`\nMatched: ${matched.arcgis} via ArcGIS, ${matched.osm} via OSM. Unmatched: ${unmatched.length}.`);
  if (unmatched.length) console.log("  Unmatched (left null):", unmatched.join(", "));
  if (warnings.length) {
    console.log("\nCross-check warnings (review):");
    for (const w of warnings) console.log("  ! " + w);
  }

  payload.locations = updated;
  payload.count = updated.length;
  payload.geocodedAt = new Date().toISOString();
  payload.geocodeSources = {
    arcgis: "UVic_Buildings_FM (services2.arcgis.com/qRqOFxxnwUHOSocZ)",
    osm: "Overpass API (campus bbox, named buildings)",
  };

  if (DRY_RUN) {
    console.log("\n--dry-run: not writing file.");
    return;
  }
  writeFileSync(OUTPUT, JSON.stringify(payload, null, 2) + "\n", "utf8");
  console.log(`\nWrote ${OUTPUT}.`);
}

main().catch((err) => {
  console.error("geocode failed:", err.message);
  process.exit(1);
});
