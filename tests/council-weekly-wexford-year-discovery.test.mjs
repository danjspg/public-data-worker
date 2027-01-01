import test from "node:test";
import assert from "node:assert/strict";
import {
  WEXFORD_LISTS_INDEX,
  planWexfordYearDiscovery,
  wexfordYearPages,
} from "../src/council-weekly-wexford.mjs";

const indexHtml = (years) => [
  "<main><h1>Planning Lists</h1>",
  ...years.map((year) => `<a href="/planning/planning-applications/planning-lists/planning-lists-for-${year}">Planning lists ${year}</a>`),
  '<a href="/ga/planning/planning-applications/planning-lists/planning-lists-for-2026">Gaeilge</a>',
  '<a href="https://example.com/planning/planning-applications/planning-lists/planning-lists-for-2027">External</a>',
  '<a href="/planning/planning-applications/planning-lists/planning-lists-for-2028/other">Other</a>',
  "</main>",
].join("");

test("official Wexford lists index discovers only canonical listed year pages", () => {
  assert.deepEqual(wexfordYearPages(indexHtml([2026, 2025, 2026, 2024]), WEXFORD_LISTS_INDEX), [
    { year: 2026, url: "https://www.wexfordcoco.ie/planning/planning-applications/planning-lists/planning-lists-for-2026" },
    { year: 2025, url: "https://www.wexfordcoco.ie/planning/planning-applications/planning-lists/planning-lists-for-2025" },
    { year: 2024, url: "https://www.wexfordcoco.ie/planning/planning-applications/planning-lists/planning-lists-for-2024" },
  ]);
});

test("new-year rollover reports an unpublished current-year page without skipping the previous year", () => {
  const plan = planWexfordYearDiscovery(indexHtml([2026, 2025, 2024]), {
    currentYear: 2027,
    startYear: 2026,
    base: WEXFORD_LISTS_INDEX,
  });
  assert.deepEqual(plan.pages.map((page) => page.year), [2026]);
  assert.deepEqual(plan.unpublishedYears, [2027]);
});

test("current-year list is read as soon as the official index publishes it", () => {
  const plan = planWexfordYearDiscovery(indexHtml([2027, 2026]), {
    currentYear: 2027,
    startYear: 2026,
    base: WEXFORD_LISTS_INDEX,
  });
  assert.deepEqual(plan.pages.map((page) => page.year), [2027, 2026]);
  assert.deepEqual(plan.unpublishedYears, []);
});

test("missing previous-year archive or unrecognised index fails closed", () => {
  assert.throws(
    () => planWexfordYearDiscovery(indexHtml([2027, 2025]), {
      currentYear: 2027,
      startYear: 2026,
      base: WEXFORD_LISTS_INDEX,
    }),
    /missing previous-year list 2026/,
  );
  assert.throws(
    () => planWexfordYearDiscovery("<main>Planning lists unavailable</main>", {
      currentYear: 2027,
      startYear: 2026,
      base: WEXFORD_LISTS_INDEX,
    }),
    /exposes no current or previous-year list/,
  );
  assert.throws(
    () => planWexfordYearDiscovery(indexHtml([2025]), {
      currentYear: 2026,
      startYear: 2026,
      base: WEXFORD_LISTS_INDEX,
    }),
    /exposes no current or previous-year list/,
  );
});
