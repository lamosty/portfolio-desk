import { expect, test } from "bun:test";
// The dashboard serves native browser modules without a compilation step.
// @ts-ignore browser JS module
import { themesBlock, strengthContext, strengthBasket, strengthMember, strengthChange, strengthPath, sameStrengthPage } from "../web/js/theme-strength.js";
// @ts-ignore shared synthetic browser fixture
import { dashboardFixture } from "./fixtures/theme-strength-dashboard.js";

test("the Themes entry defaults to a cache-only loading region and observed URLs pin the returned session", () => {
  expect(String(themesBlock())).toContain('id="theme-strength"');
  expect(String(themesBlock())).toContain("Loading cached theme strength");
  expect(strengthPath({ view: "current", date: "2026-11-30" }, "synthetic-0", 50)).toBe("/api/theme-strength?view=current&limit=50&offset=50&basket=synthetic-0");
  expect(strengthPath({ view: "observed", date: "2026-12-02" }, "synthetic-0", 100)).toContain("date=2026-12-02");
});

test("current 173 versus original 149 is explicitly separate from observed acceleration", () => {
  const d = dashboardFixture(), rendered = String(strengthContext(d));
  expect(rendered).toContain("Current scored cohort: 173");
  expect(rendered).toContain("149"); expect(rendered).toContain("30 Nov 2026");
  expect(rendered).toContain("This is not observed acceleration");
  expect(rendered).toContain("selected the highest-coverage session");
  expect(rendered).not.toContain("+24");
  const one = String(strengthContext(dashboardFixture({ view: "observed", mode: "one" })));
  expect(one).toContain("Only one saved observation");
  expect(one).toContain("149");
});

test("basket summaries retain all five breadth denominators, source scope, unavailable slots and signed saved changes", () => {
  const d = dashboardFixture({ view: "observed" }), b = d.rows[0], rendered = String(strengthBasket(b, true));
  for (const w of [10, 20, 50, 100, 200]) expect(rendered).toContain(`Above ${w}-session average`);
  expect(rendered).toContain("50 above / 100 eligible / 107 total");
  expect(rendered).toContain("30 above / 96 eligible / 107 total");
  expect(rendered).toContain("Broad technology proxy"); expect(rendered).toContain("27 Nov 2026");
  expect(rendered).toContain("Foreign: 10"); expect(rendered).toContain("+3.25 points");
  expect(rendered).toContain("+3 (positive is toward rank 1)");
  expect(rendered).toContain("1 Dec 2026"); expect(rendered).toContain("2 Dec 2026");
  expect(String(strengthBasket(d.rows[1], true))).toContain("Membership unavailable: Synthetic official source");
  const partial = String(strengthBasket(d.rows[2], true));
  expect(partial).toContain("Desk-curated"); expect(partial).toContain("A competing basket changed membership");
  expect(partial).toContain("+3.25 points");
});

test("all five raw member inputs and percentiles stay reachable and missing reasons are escaped intact", () => {
  const d = dashboardFixture({ view: "observed", basket: "synthetic-0", limit: 50 }), text = String(strengthMember(d.rows[0], true));
  for (const label of ["20-session return", "60-session return", "120-session return", "Distance from 50-session average", "Distance from 200-session average"]) expect(text).toContain(label);
  expect(text.match(/Percentile:/g)).toHaveLength(5);
  expect(text).toContain('href="#/symbol/SYNAA"'); expect(text).toContain("+12.34%"); expect(text).toContain("−5.67%");
  const tail = dashboardFixture({ basket: "synthetic-0", offset: 100, limit: 50 });
  expect(tail.rows).toHaveLength(7); expect(tail.nextOffset).toBeNull();
  const incomplete = String(strengthMember(tail.rows[5], false));
  expect(incomplete).toContain("Missing expected close on 2026-09-11"); expect(incomplete).toContain("unranked");
  const unsafe = String(strengthMember({ ...tail.rows[6], label: '<img src=x onerror="alert(1)">', reason: "<script>bad</script>", sourceUrl: "javascript:alert(1)" }, false));
  expect(unsafe).not.toContain("<img"); expect(unsafe).not.toContain("<script>"); expect(unsafe).not.toContain('href="javascript:');
  expect(unsafe).toContain("&lt;img"); expect(unsafe).toContain("No verified daily-history route");
});

test("page guard refuses different views, sessions, repaired cohorts and changed basket summaries", () => {
  const summary = dashboardFixture(), member = dashboardFixture({ basket: "synthetic-0" }), b = summary.rows[0];
  expect(sameStrengthPage(summary, member, b)).toBe(true);
  for (const changed of [{ ...member, view: "observed" }, { ...member, asOfDate: "2026-12-01" }, { ...member, context: { ...member.context, coverage: { rankedSymbols: 149 } } }, { ...member, basket: { ...member.basket, avgScore: 64 } }]) expect(sameStrengthPage(summary, changed, b)).toBe(false);
  const unavailable = String(strengthChange({ status: "unavailable", reason: "Cohort changed <unsafe>", latestDate: "2026-11-30", previousDate: "2026-11-27" }));
  expect(unavailable).toContain("Cohort changed &lt;unsafe&gt;"); expect(unavailable).not.toContain("+24");
});
