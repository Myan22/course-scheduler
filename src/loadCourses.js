import { readFileSync } from "node:fs";
import { parse } from "csv-parse/sync";

// Loads the enriched course catalog into the `courses` table.
// Expects headers from courses1and2_enriched.csv:
//   section, course_code, course_number, course_faculty, course_level,
//   course_name, link, description, units, hours, notes, prereq_coreq,
//   fall_2026_link, spring_2027_link
export function loadCourses(db, path = "courses1and2_enriched.csv") {
  const raw = readFileSync(path, "utf8");
  const rows = parse(raw, { columns: true, skip_empty_lines: true, trim: true });

  const insert = db.prepare(`
    INSERT OR REPLACE INTO courses (
      course_code, section, course_number, course_faculty, course_level,
      course_name, link, description, units, hours, notes, prereq_coreq,
      fall_2026_link, spring_2027_link
    ) VALUES (
      @course_code, @section, @course_number, @course_faculty, @course_level,
      @course_name, @link, @description, @units, @hours, @notes, @prereq_coreq,
      @fall_2026_link, @spring_2027_link
    )
  `);

  const insertMany = db.transaction((records) => {
    for (const r of records) {
      if (!r.course_code) continue;
      insert.run({
        course_code: r.course_code,
        section: r.section ?? "",
        course_number: r.course_number ?? "",
        course_faculty: r.course_faculty ?? "",
        course_level:
          r.course_level !== undefined && r.course_level !== ""
            ? Number(r.course_level)
            : null,
        course_name: r.course_name ?? "",
        link: r.link ?? "",
        description: r.description ?? "",
        units: r.units ?? "",
        hours: r.hours ?? "",
        notes: r.notes ?? "",
        prereq_coreq: r.prereq_coreq ?? "",
        fall_2026_link: r.fall_2026_link ?? "",
        spring_2027_link: r.spring_2027_link ?? "",
      });
    }
  });

  insertMany(rows);
  return rows.length;
}

// Distinct Banner subject codes to scrape (e.g. MATH, CHEM, ED-P).
export function listSubjects(db) {
  return db
    .prepare(
      `SELECT DISTINCT course_faculty AS subject
       FROM courses
       WHERE course_faculty IS NOT NULL AND course_faculty != ''
       ORDER BY course_faculty`
    )
    .all()
    .map((r) => r.subject);
}
