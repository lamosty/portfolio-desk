// Read-only JSON client. Every response is {meta, data}; panel failures become {unavailable, reason}.
const cache = new Map();
const TTL = 60_000;
export let lastMeta = null;

export async function getPanel(path, { fresh = false } = {}) {
  const hit = cache.get(path);
  if (!fresh && hit && Date.now() - hit.at < TTL) return hit.promise;
  const promise = fetch(path, { headers: { Accept: "application/json" } })
    .then(async (r) => {
      const body = await r.json().catch(() => null);
      if (!body || typeof body !== "object") return { meta: null, data: { unavailable: true, reason: `The desk API answered HTTP ${r.status} without JSON.` } };
      if (body.meta) lastMeta = body.meta;
      if (!r.ok) return { meta: body.meta, data: { unavailable: true, reason: body.data?.reason ?? body.data?.error ?? `HTTP ${r.status}` } };
      return body;
    })
    .catch(() => ({ meta: null, data: { unavailable: true, reason: "The local desk API could not be reached. Start it with bun run src/web/server.ts." } }));
  cache.set(path, { at: Date.now(), promise });
  return promise;
}
export const forget = (path) => cache.delete(path);

// Tools can return per-row failures in an HTTP 200 response.
export function refreshProblem(value) {
  if (!value || typeof value !== "object") return null;
  if (value.unavailable) return typeof value.unavailable === "string" ? value.unavailable : value.reason ?? "Coverage unavailable.";
  if (typeof value.error === "string") return value.error;
  for (const child of Object.values(value)) {
    const problem = refreshProblem(child);
    if (problem) return problem;
  }
  return null;
}

/** Explicit per-symbol refresh: preview is a GET, spending is a same-origin JSON POST of {}. */
export async function refreshPreview(symbol, kind) {
  const r = await fetch(`/api/symbol/${encodeURIComponent(symbol)}/refresh?kind=${encodeURIComponent(kind)}`);
  return r.json();
}
export async function refreshRun(symbol, kind) {
  const session = await fetch("/auth/session", { headers: { Accept: "application/json" } });
  if (session.status === 401) { window.location.assign("/login"); return { status: 401, body: null }; }
  const csrf = session.ok ? (await session.json()).csrfToken : null;
  const r = await fetch(`/api/symbol/${encodeURIComponent(symbol)}/refresh?kind=${encodeURIComponent(kind)}`, {
    method: "POST", headers: { "Content-Type": "application/json", ...(csrf ? { "X-CSRF-Token": csrf } : {}) }, body: "{}",
  });
  const body = await r.json().catch(() => null);
  return { status: r.status, body };
}
