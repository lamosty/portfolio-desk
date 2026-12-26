// Where to go once signed in: the page that was asked for, if it is a path on this site; never a
// full address, so a crafted link can't send the reader elsewhere. Anything else goes to the first page.
const target = (() => {
  const next = new URLSearchParams(location.search).get("next");
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\")) return "/";
  try {
    const url = new URL(next, location.origin);
    return url.origin === location.origin && url.pathname !== "/login" && !url.pathname.startsWith("/auth/") ? url.pathname + url.search + url.hash : "/";
  } catch { return "/"; }
})();
// Keep the one-time credential out of history and every HTTP URL.
let enrollment = new URLSearchParams(location.hash.slice(1)).get("enroll");
if (location.hash) history.replaceState(null, "", "/login");
// A link opened from another app or site arrives without the SameSite=Strict session cookie, so the
// server shows this page although the browser is signed in. This same-site request does carry the
// cookie: when the session is valid, go straight on instead of asking for the passkey again.
if (!enrollment) fetch("/auth/session").then(r => { if (r.ok) location.replace(target); }).catch(() => {});
const button = document.querySelector("#continue"), status = document.querySelector("#status");
if (enrollment) {
  document.querySelector("h1").textContent = "Set up your passkey.";
  document.querySelector("#intro").textContent = "Save a passkey on a device you trust. This invitation expires in 15 minutes.";
  button.textContent = "Create a passkey";
}
const decode = value => Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
const encode = value => btoa(String.fromCharCode(...new Uint8Array(value))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
button.addEventListener("click", async () => {
  button.disabled = true;
  status.textContent = "Follow your device’s passkey prompt.";
  try {
    if (!window.PublicKeyCredential) throw new Error("Passkeys need a supported browser over HTTPS.");
    const start = await fetch("/auth/bootstrap");
    if (!start.ok) throw new Error("Login is busy. Try again in a few minutes.");
    const { csrfToken } = await start.json();
    const post = async (path, body) => {
      const result = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }, body: JSON.stringify(body) });
      if (!result.ok) throw new Error(result.status === 429 ? "Too many attempts. Wait a moment and try again." : "Passkey check failed. Try again, or request a new invitation if this one expired.");
      return result.json();
    };
    const kind = enrollment ? "enroll" : "login";
    const options = await post(`/auth/${kind}/options`, enrollment ? { enrollment } : {});
    options.challenge = decode(options.challenge);
    if (enrollment) options.user.id = decode(options.user.id);
    for (const field of ["allowCredentials", "excludeCredentials"]) for (const credential of options[field] ?? []) credential.id = decode(credential.id);
    const credential = enrollment ? await navigator.credentials.create({ publicKey: options }) : await navigator.credentials.get({ publicKey: options });
    if (!credential) throw new Error("No passkey was selected. Try again.");
    const response = credential.response;
    const serialized = { id: credential.id, rawId: encode(credential.rawId), type: credential.type,
      authenticatorAttachment: credential.authenticatorAttachment, clientExtensionResults: credential.getClientExtensionResults(),
      response: { clientDataJSON: encode(response.clientDataJSON), ...(enrollment
        ? { attestationObject: encode(response.attestationObject), transports: response.getTransports?.() ?? [] }
        : { authenticatorData: encode(response.authenticatorData), signature: encode(response.signature), userHandle: response.userHandle ? encode(response.userHandle) : null }) } };
    await post(`/auth/${kind}/verify`, { credential: serialized });
    enrollment = null;
    location.replace(target);
  } catch (error) {
    status.textContent = error.name === "NotAllowedError" ? "The passkey prompt was cancelled or timed out. Try again." : error.message;
    button.disabled = false;
  }
});
