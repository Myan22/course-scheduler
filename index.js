import { openDb, resetSchema, DB_PATH, TERMS } from "./src/db.js";
import { loadCourses } from "./src/loadCourses.js";
import { scrapeSchedule, updateCourseFlags } from "./src/scrapeSchedule.js";

// Build the local class-list database from scratch:
//   1. Load the enriched course catalog (courses1and2_enriched.csv).
//   2. Scrape every subject's sections + meeting times from Banner, for each term.
//   3. Flag which courses actually have classes scheduled per term.
async function main() {
  const db = openDb(DB_PATH);
  resetSchema(db);

  const courseCount = loadCourses(db);
  console.log(`Loaded ${courseCount} courses into ${DB_PATH}.`);

  console.log("Scraping Banner class schedules...");
  const sectionCount = await scrapeSchedule(db);
  updateCourseFlags(db);

  const meetingCount = db.prepare(`SELECT COUNT(*) AS n FROM meetings`).get().n;
  console.log(`\nDone: ${sectionCount} sections, ${meetingCount} meeting times.`);

  for (const term of TERMS) {
    const col = term.key === "fall_2026" ? "has_fall_2026" : "has_spring_2027";
    const offered = db
      .prepare(`SELECT COUNT(*) AS n FROM courses WHERE ${col} = 1`)
      .get().n;
    console.log(`  ${term.label}: ${offered} catalog courses have classes scheduled`);
  }

  db.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
