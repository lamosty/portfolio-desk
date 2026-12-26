/** `?view=recording` or `?view=normal` on a page sets or clears the recording cookie on the server and
 * redirects to the same page without the switch, so the very first paint is already masked and the switch
 * never lingers in the address bar. Secure follows the request's scheme, including a proxy's
 * X-Forwarded-Proto, so the cookie also works on a plain-HTTP local install. */
export function viewSwitch(url: URL, headers: Headers): Response | null {
  const view = url.searchParams.get("view");
  if (view !== "recording" && view !== "normal") return null;
  const next = new URL(url);
  next.searchParams.delete("view");
  const on = view === "recording";
  const secure = url.protocol === "https:" || headers.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https";
  return new Response(null, { status: 303, headers: {
    Location: next.pathname + next.search,
    "Set-Cookie": `oml-view=${on ? "recording" : ""}; Path=/; Max-Age=${on ? 21600 : 0}; SameSite=Strict${secure ? "; Secure" : ""}`,
    "Cache-Control": "no-store",
  } });
}
