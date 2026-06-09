# UVic Schedule Builder

A small Node.js app to help build a school schedule for the University of Victoria (UVic).

> Unofficial, personal project. Not affiliated with or endorsed by the University
> of Victoria. It reads UVic's public calendar (Kuali) and Banner class-search
> endpoints; use it at your own risk and respect UVic's terms.

We start from a list of courses, enrich each one from the UVic calendar (Kuali) API, then scrape the live class schedule (sections + meeting times) from Banner into a local SQLite database that can be queried for scheduling logic.

## Data sources

### 1. Course catalog (CSV)
The seed list lives in `courses1and2.csv` (1st/2nd-year courses):

| Column           | Description                                  | Example                                |
| ---------------- | -------------------------------------------- | -------------------------------------- |
| `section`        | Category / faculty                           | `Mathematics (MATH)`                   |
| `course_code`    | Subject + number                             | `MATH202`                              |
| `course_number`  | Number portion                               | `202`                                  |
| `course_faculty` | Subject code                                 | `MATH`                                 |
| `course_level`   | Year level                                   | `2`                                    |
| `course_name`    | Title                                        | `Intermediate Calculus for CSC and EOS`|
| `link`           | UVic calendar (Kuali) page URL               | `https://www.uvic.ca/calendar/...`     |

### 2. Enriched catalog
`npm run enrich` reads `courses1and2.csv`, crawls each course's Kuali JSON
(`https://uvic.kuali.co/api/v1/catalog/course/<catalogId>/<pid>`) and writes
`courses1and2_enriched.csv` with extra columns: `description`, `units`, `hours`,
`notes`, `prereq_coreq`, `fall_2026_link`, `spring_2027_link`.

### 3. Live class schedule (Banner)
`npm run build` loads the enriched catalog into SQLite and scrapes UVic's Banner
class-search JSON API for every subject, for each term, capturing all sections
and their meeting times.

### 4. Locations (`locations.json`)
`npm run locations` reads the built database and pulls the unique class
locations (the `building` codes from `meetings`) into `locations.json` — a
hand-curated registry of static data about each place classes are held.

Banner only exposes a numeric building code per meeting (e.g. `219`) with no
usable description, so the building code is the location's identity, and
`locations.json` is the single source of truth for the human-readable `name`.
Coordinates/address are public static data we fill in over time. Each entry
looks like:

```json
{
  "code": "115",                       // building code (identity, from Banner)
  "campuses": ["Main (Gordon Head)"],  // campus(es) the building appears under
  "name": "Clearihue Building",        // curated: human-readable building name
  "short_name": "CLE",                 // curated: abbreviation (filled by geocode)
  "address": "",                        // curated
  "latitude": 48.464401,                // curated (filled by geocode)
  "longitude": -123.310378,             // curated (filled by geocode)
  "coords_source": "arcgis:UVic_Buildings_FM", // provenance of the coordinates
  "notes": ""                           // curated
}
```

`code` and `campuses` are derived from the DB and refreshed on every run. The
curated fields (including `name`) are **never overwritten** by a pull, so
re-running is safe: it preserves anything you've filled in and only appends
newly seen buildings as blank stubs to fill out by hand. Pass an alternate
output path as an argument to override the default `locations.json`
(e.g. `npm run locations -- tmp.json`).

### 5. Coordinates (`npm run geocode`)
`npm run geocode` fills in `latitude` / `longitude` / `short_name` on each
`locations.json` entry by cross-referencing two public sources of UVic building
geodata (no API key needed):

1. **ArcGIS (authoritative)** — UVic Facilities Management's `UVic_Buildings_FM`
   feature layer (the data behind UVic's official campus map). Its
   `BuildingNumber` matches our Banner `code`, and `BuildingCode` gives the
   abbreviation (e.g. `CLE`). We match by code and take the area-weighted
   polygon centroid. `coords_source` records this as `arcgis:UVic_Buildings_FM`.
2. **OpenStreetMap (cross-check / fallback)** — named building footprints in the
   campus bounding box via the Overpass API. Used to sanity-check each ArcGIS
   coordinate (the script flags any building where the two sources disagree by
   more than 150 m) and as a fallback for codes ArcGIS doesn't cover.

It writes coordinates only — curated `name`/`address`/`notes` are left alone —
so it's safe to re-run, and supports `--dry-run` to preview without writing.
Anything it can't confidently match (e.g. `FLD` = a generic sports field) is
left `null`.

> Coordinates are building centroids in WGS84 (lat/long), intended for
> straight-line distance estimates between class locations.

> Building names live in one place — `locations.json`. Fill in the `name` for
> any newly seen code there; the web UI loads it via `/api/locations` to label
> class locations.

## Database

File-backed SQLite at `data/classlist.db` (rebuilt on each `npm run build`).
One course has many sections; each section has many meeting times:

- **courses** — catalog + enriched fields, plus `has_fall_2026` / `has_spring_2027` flags
- **sections** — one row per class section per term (CRN, sequence, schedule type,
  enrollment/seats, instructors, campus, instructional method)
- **meetings** — one row per meeting time (days, begin/end time, building, room, dates)

```
courses (course_code) 1──< sections (crn, term) 1──< meetings
```

## Getting started

```bash
npm install

# 1. Enrich the catalog from the Kuali API (writes courses1and2_enriched.csv)
npm run enrich

# 2. Build the SQLite DB and scrape Banner schedules for both terms
npm run build

# 3. Pull the building registry out of the DB (writes locations.json)
npm run locations

# 4. Fill in building coordinates from UVic ArcGIS + OpenStreetMap
npm run geocode
```

## Terms

Configured in `src/db.js` (`TERMS`). Currently Fall 2026 (`202609`) and Spring 2027 (`202701`).

## Tech

- **Node.js** (built-in `fetch`)
- **better-sqlite3** (file-backed at `data/classlist.db`)
- **csv-parse**

## Notes

- The Banner scrape indexes all levels for each subject, so `sections` can contain
  courses beyond the 1st/2nd-year catalog.
- `data/` is git-ignored; the DB is a rebuildable artifact.
