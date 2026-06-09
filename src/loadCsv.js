import { readFileSync } from "node:fs";
import { parse } from "csv-parse/sync";
import { parseCourse, courseLevel } from "./parseCourse.js";

// Reads a course catalog CSV and inserts every row into the courses table.
// Expects headers: section, course_code, course_number, course_faculty, course_level, course_name, link
// (legacy "course" column is still parsed if present)
export function loadCsv(db, path = "courses1and2.csv") {
  const raw = readFileSync(path, "utf8");
  const rows = parse(raw, {
    columns: true,
    skip_empty_lines: true,
    trim: true,
  });

  const insert = db.prepare(
    `INSERT INTO courses (
      section, course_code, course_number, course_faculty, course_level, course_name, link
    ) VALUES (
      @section, @course_code, @course_number, @course_faculty, @course_level, @course_name, @link
    )`
  );

  const insertMany = db.transaction((records) => {
    for (const r of records) {
      const parsed =
        r.course_code != null && r.course_code !== ""
          ? {
              course_code: r.course_code ?? "",
              course_number: r.course_number ?? "",
              course_faculty: r.course_faculty ?? "",
              course_name: r.course_name ?? "",
            }
          : parseCourse(r.course ?? "");

      const level =
        r.course_level !== undefined && r.course_level !== ""
          ? Number(r.course_level)
          : courseLevel(parsed.course_number);

      insert.run({
        section: r.section ?? "",
        course_code: parsed.course_code,
        course_number: parsed.course_number,
        course_faculty: parsed.course_faculty,
        course_level: level,
        course_name: parsed.course_name,
        link: r.link ?? "",
      });
    }
  });

  insertMany(rows);
  return rows.length;
}
