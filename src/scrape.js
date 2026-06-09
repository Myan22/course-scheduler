// Scraper stub.
//
// Plan: for each course row, fetch its `link` and pull out extra details
// (description, credits, prerequisites, term offered, ...). Each new field
// becomes a new column via addColumn() in db.js.
//
// This is just a placeholder so the wiring exists; flesh it out as we go.

export async function scrapeCourse(link) {
  // TODO: fetch(link) and parse the UVic calendar page.
  // The calendar is a single-page app, so we may need its underlying JSON API
  // rather than the rendered HTML. Investigate before building this out.
  return { link, scraped: false };
}

export async function scrapeAll(db, { limit = Infinity } = {}) {
  const rows = db
    .prepare(`SELECT id, link FROM courses WHERE link IS NOT NULL LIMIT ?`)
    .all(limit === Infinity ? -1 : limit);

  const results = [];
  for (const row of rows) {
    results.push(await scrapeCourse(row.link));
  }
  return results;
}
