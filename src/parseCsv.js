import { readFileSync, writeFileSync } from "node:fs";
import { parse } from "csv-parse/sync";
import { parseCourse, courseLevel } from "./parseCourse.js";

const INPUT = process.argv[2] ?? "courses1and2.csv";
const OUTPUT = process.argv[3] ?? INPUT;

const raw = readFileSync(INPUT, "utf8");
const rows = parse(raw, {
  columns: true,
  skip_empty_lines: true,
  trim: true,
});

const out = rows.map((row) => {
  const base =
    row.course_code != null && row.course_code !== ""
      ? {
          section: row.section ?? "",
          course_code: row.course_code,
          course_number: row.course_number ?? "",
          course_faculty: row.course_faculty ?? "",
          course_name: row.course_name ?? "",
          link: row.link ?? "",
        }
      : (() => {
          const parsed = parseCourse(row.course ?? "");
          return {
            section: row.section ?? "",
            course_code: parsed.course_code,
            course_number: parsed.course_number,
            course_faculty: parsed.course_faculty,
            course_name: parsed.course_name,
            link: row.link ?? "",
          };
        })();

  return {
    ...base,
    course_level: courseLevel(base.course_number),
  };
});

const header =
  "section,course_code,course_number,course_faculty,course_level,course_name,link\n";
const body = out
  .map((row) => {
    const fields = [
      row.section,
      row.course_code,
      row.course_number,
      row.course_faculty,
      row.course_level,
      row.course_name,
      row.link,
    ];
    return fields
      .map((value) => {
        const text = String(value ?? "");
        return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
      })
      .join(",");
  })
  .join("\n");

writeFileSync(OUTPUT, header + body + "\n", "utf8");
console.log(`Wrote ${out.length} rows to ${OUTPUT}`);
