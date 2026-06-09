// Minimal client for UVic's Banner 9 Student Registration self-service class search.
//
// The class-search page is JS-driven, but it's backed by a JSON API. The flow:
//   1. GET  /classSearch/classSearch          -> issues a JSESSIONID cookie
//   2. POST /term/search?mode=search          -> registers the term in the session
//   3. POST /classSearch/resetDataForm        -> clears the previous search (required
//                                                between searches, or stale results return)
//   4. GET  /searchResults/searchResults?...  -> returns sections as JSON
//
// Node's fetch doesn't persist cookies, so we track JSESSIONID manually.

const BASE = "https://banner.uvic.ca/StudentRegistrationSsb/ssb";
const PAGE_SIZE = 500;

export class BannerClient {
  constructor() {
    this.cookie = null;
  }

  #headers(extra = {}) {
    return {
      "X-Requested-With": "XMLHttpRequest",
      ...(this.cookie ? { Cookie: this.cookie } : {}),
      ...extra,
    };
  }

  #captureCookie(res) {
    const setCookies =
      typeof res.headers.getSetCookie === "function"
        ? res.headers.getSetCookie()
        : [res.headers.get("set-cookie")].filter(Boolean);
    for (const sc of setCookies) {
      const m = /JSESSIONID=([^;]+)/.exec(sc || "");
      if (m) this.cookie = `JSESSIONID=${m[1]}`;
    }
  }

  async init() {
    const res = await fetch(`${BASE}/classSearch/classSearch`, {
      headers: this.#headers(),
      redirect: "manual",
    });
    this.#captureCookie(res);
    if (!this.cookie) throw new Error("Banner: failed to obtain session cookie");
  }

  async setTerm(termCode) {
    const res = await fetch(`${BASE}/term/search?mode=search`, {
      method: "POST",
      headers: this.#headers({
        "Content-Type": "application/x-www-form-urlencoded",
      }),
      body: new URLSearchParams({ term: termCode }).toString(),
    });
    this.#captureCookie(res);
    if (!res.ok) throw new Error(`Banner: setTerm ${termCode} -> HTTP ${res.status}`);
  }

  async resetForm() {
    await fetch(`${BASE}/classSearch/resetDataForm`, {
      method: "POST",
      headers: this.#headers(),
    });
  }

  async #searchPage(subject, termCode, offset) {
    const params = new URLSearchParams({
      txt_subject: subject,
      txt_courseNumber: "",
      txt_term: termCode,
      pageOffset: String(offset),
      pageMaxSize: String(PAGE_SIZE),
      sortColumn: "subjectDescription",
      sortDirection: "asc",
    });
    const res = await fetch(`${BASE}/searchResults/searchResults?${params}`, {
      headers: this.#headers(),
    });
    if (!res.ok) throw new Error(`Banner: search ${subject} -> HTTP ${res.status}`);
    return res.json();
  }

  // Returns all section records for one subject in one term (paginated).
  async searchSubject(subject, termCode, { retries = 3 } = {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.resetForm();
        const first = await this.#searchPage(subject, termCode, 0);
        const total = first.totalCount || 0;
        const rows = first.data || [];
        while (rows.length < total) {
          const page = await this.#searchPage(subject, termCode, rows.length);
          const data = page.data || [];
          if (data.length === 0) break;
          rows.push(...data);
        }
        return rows;
      } catch (err) {
        if (attempt >= retries) throw err;
        await new Promise((r) => setTimeout(r, 400 * 2 ** attempt));
      }
    }
  }
}
