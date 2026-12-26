import { expect, test } from "bun:test";
import { viewSwitch } from "../src/web/view-switch";
// @ts-expect-error No-build browser formats.
import { maskAmounts, maskAmountsHtml } from "../web/js/util.js";
// @ts-expect-error No-build browser formats.
import { maskMarkdown, renderMarkdown } from "../web/js/markdown.js";

test("the server switches the recording view by cookie and drops the switch from the address", () => {
  const on = viewSwitch(new URL("http://desk.test/co/ZZQX?view=recording&tab=notes"), new Headers({ "x-forwarded-proto": "https" }))!;
  expect(on.status).toBe(303);
  expect(on.headers.get("location")).toBe("/co/ZZQX?tab=notes");
  expect(on.headers.get("set-cookie")).toBe("oml-view=recording; Path=/; Max-Age=21600; SameSite=Strict; Secure");
  const off = viewSwitch(new URL("http://localhost:8080/?view=normal"), new Headers())!;
  expect(off.headers.get("location")).toBe("/");
  expect(off.headers.get("set-cookie")).toBe("oml-view=; Path=/; Max-Age=0; SameSite=Strict");
  expect(viewSwitch(new URL("http://desk.test/book"), new Headers())).toBeNull();
  expect(viewSwitch(new URL("http://desk.test/book?view=other"), new Headers())).toBeNull();
});

test("finished HTML is masked when a number and its unit sit in different elements", () => {
  expect(maskAmountsHtml("<p>Buy <strong>12</strong> shares, about €<span>1,234</span> or <em>5 000</em> EUR</p>"))
    .not.toMatch(/12|1,234|5 000/);
  expect(maskAmountsHtml("<td>4 200</td> <td>€</td>")).toBe("<td>€•••</td> <td></td>");
  expect(maskAmountsHtml('<a href="/co/ZZQX">2.3% of your portfolio</a> at $300 · 3 sessions')).toBe('<a href="/co/ZZQX">2.3% of your portfolio</a> at $300 · 3 sessions');
  expect(maskAmountsHtml('<div style="width:12px">shares</div>')).toBe('<div style="width:12px">shares</div>');
});

test("email addresses are masked in text and HTML", () => {
  expect(maskAmounts("Write to someone.private@example.invalid today")).toBe("Write to •••@••• today");
  expect(maskAmountsHtml('<a href="mailto:a.b@mail.example.test">a.b@mail.example.test</a>')).toBe('<a href="mailto:•••@•••">•••@•••</a>');
});

test("rendered Markdown is masked in the browser's recording view and untouched otherwise", () => {
  const text = "Sold **12** shares for €**1,468**.";
  expect(renderMarkdown(text)).toContain("12");
  maskMarkdown(maskAmountsHtml);
  try {
    const out = renderMarkdown(text);
    expect(out).not.toMatch(/12|1,468/);
    expect(out).toContain("shares");
  } finally { maskMarkdown(null); }
  expect(renderMarkdown(text)).toContain("1,468");
});
