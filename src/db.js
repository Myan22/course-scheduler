import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";

export const DB_PATH = "data/classlist.db";

// Terms we index. month: 09 = Fall, 01 = Spring (year + month -> Banner term code).
export const TERMS = [
  { key: "fall_2026", code: "202609", label: "Fall 2026" },
  { key: "spring_2027", code: "202701", label: "Spring 2027" },
];

// File-backed SQLite database. Persisted to disk so scraped schedule data
// survives between runs and can be queried directly.
//
// Data model (one course -> many sections -> many meeting times):
//   courses   seed catalog data (from courses1and2_enriched.csv + Kuali)
//   sections  one row per class section, per term (scraped from Banner)
//   meetings  one row per meeting time within a section
//   preferences user/app settings that should survive refreshes and rebuilds
export function openDb(path = DB_PATH) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  createSchema(db);
  return db;
}

export function createSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS courses (
      course_code     TEXT PRIMARY KEY,
      section         TEXT,
      course_number   TEXT,
      course_faculty  TEXT,
      course_level    INTEGER,
      course_name     TEXT,
      link            TEXT,
      description     TEXT,
      units           TEXT,
      hours           TEXT,
      notes           TEXT,
      prereq_coreq    TEXT,
      fall_2026_link  TEXT,
      spring_2027_link TEXT,
      has_fall_2026   INTEGER NOT NULL DEFAULT 0,
      has_spring_2027 INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS sections (
      crn                   TEXT NOT NULL,
      term                  TEXT NOT NULL,
      term_label            TEXT,
      course_code           TEXT,
      subject               TEXT,
      course_number         TEXT,
      sequence              TEXT,
      title                 TEXT,
      schedule_type         TEXT,
      instructional_method  TEXT,
      campus                TEXT,
      credit_hours          TEXT,
      max_enrollment        INTEGER,
      enrollment            INTEGER,
      seats_available       INTEGER,
      wait_capacity         INTEGER,
      wait_count            INTEGER,
      wait_available        INTEGER,
      open_section          INTEGER,
      instructors           TEXT,
      PRIMARY KEY (crn, term)
    );

    CREATE TABLE IF NOT EXISTS meetings (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      crn           TEXT NOT NULL,
      term          TEXT NOT NULL,
      schedule_type TEXT,
      meeting_type  TEXT,
      begin_time    TEXT,
      end_time      TEXT,
      monday        INTEGER,
      tuesday       INTEGER,
      wednesday     INTEGER,
      thursday      INTEGER,
      friday        INTEGER,
      saturday      INTEGER,
      sunday        INTEGER,
      building      TEXT,
      building_desc TEXT,
      room          TEXT,
      start_date    TEXT,
      end_date      TEXT,
      hours_week    REAL
    );

    CREATE INDEX IF NOT EXISTS idx_sections_course ON sections(course_code);
    CREATE INDEX IF NOT EXISTS idx_sections_term ON sections(term);
    CREATE INDEX IF NOT EXISTS idx_meetings_section ON meetings(crn, term);

    CREATE TABLE IF NOT EXISTS preferences (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

// Drops the scraped tables so a build run starts from a clean slate.
export function resetSchema(db) {
  db.exec(`
    DROP TABLE IF EXISTS meetings;
    DROP TABLE IF EXISTS sections;
    DROP TABLE IF EXISTS courses;
  `);
  createSchema(db);
}
