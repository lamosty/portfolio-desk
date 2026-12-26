import { existsSync, readFileSync, readdirSync, mkdirSync, openSync, closeSync, fsyncSync, writeFileSync, renameSync, rmSync, lstatSync, constants } from "node:fs";
import { join, resolve } from "node:path";
import { digest, type Decision } from "./price-watch-model";
import { ownedText, readJournal, requireJournalIntegrity, validateIdeaDelta, appendJournalRows, receipt, verifyOwnerEvidence, withJournalLockAsync } from "./idea-journal";
import { ownerModeState } from "./price-watch";
import { logOwnerPost, ownerPostChanges, ownerPostPublication, ownerPostsText, type OwnerPostInput } from "./owner-posts";
import { config } from "./config";

export function jobBaseline(root: string) {
  const file = join(root, "baseline.json");
  return existsSync(file) ? JSON.parse(ownedText(file)) : undefined;
}
export function ownerReplyAuthorized(baseline: any, target: string) {
  const owner = baseline.ownerReply;
  if (baseline.job !== "reply" || baseline.machineAlarmRead || typeof baseline.liveDataDir !== "string"
    || resolve(baseline.liveDataDir) !== resolve(target) || !owner || typeof owner.words !== "string" || typeof owner.time !== "string") return false;
  try { verifyOwnerEvidence(target, { words: owner.words, agreedAt: owner.time, evidence: owner.evidence }); return owner.evidence?.kind === "telegram"; }
  catch { return false; }
}
export function assertJobIdeaAuthority(input: { source?: string; origin?: string; [key: string]: unknown }, baseline: any, target: string, previous?: Decision) {
  if (!baseline || ownerReplyAuthorized(baseline, target)) return;
  if (input.source === "interactive" || input.origin?.trim().toLowerCase() === "owner"
    || ["ownerAgreement", "revokeAgreement", "stageFraction", "orderIntent", "ownerResponse", "discussions"].some(k => Object.hasOwn(input, k)
      && !(previous && ["stageFraction", "orderIntent", "ownerResponse", "discussions"].includes(k)
        && JSON.stringify(input[k]) === JSON.stringify((previous as unknown as Record<string, unknown>)[k]))))
    throw new Error("Background research cannot record owner authority; use the owner's interactive reply.");
}
export function assertJobNoteAuthority(note: { title: string; source?: string; job?: string; betCardChoice?: unknown }, baseline: any, target: string) {
  if (!baseline || ownerReplyAuthorized(baseline, target)) return;
  const acknowledgement = baseline.job === "morning" && /^Owner mode: normal until \d{4}-\d{2}-\d{2}$/.test(note.title) && ownerModeState(target).expired;
  if (note.source !== undefined && note.source !== "background" || Object.hasOwn(note, "betCardChoice")
    || note.title.startsWith("Owner mode:") && !acknowledgement)
    throw new Error("Background research cannot record owner decisions; only the morning job may acknowledge an expired mode.");
}

export function logOwnerPostTool(input: Omit<OwnerPostInput, "conversation"> & { conversation?: string }) {
  const cfg = config(), baseline = jobBaseline(cfg.dataDir);
  if (baseline && !ownerReplyAuthorized(baseline, baseline.liveDataDir))
    throw new Error("Only an authenticated Telegram reply can draft an owner post.");
  const conversation = input.conversation ?? (baseline ? cfg.lead : undefined);
  if (!conversation) throw new Error("Use the Coplora conversation where the owner pasted the post.");
  // A headless Telegram reply has no Coplora conversation of its own. The
  // configured lead is its fallback link, and channel preserves the provenance.
  return logOwnerPost({ ...input, conversation }, cfg.dataDir, baseline ? "telegram" : undefined);
}

export async function publishJob(dir: string, target: string, signal: AbortSignal) {
  const baseline = JSON.parse(ownedText(join(dir, "baseline.json")));
  const ideas = existsSync(join(dir, "ideas.jsonl")) ? ownedText(join(dir, "ideas.jsonl")) : "";
  if (typeof baseline.runId !== "string" || !ideas.startsWith(baseline.ideas)) throw new Error("Job idea log does not extend its starting copy; drafts retained.");
  const delta = ideas.slice(baseline.ideas.length);
  if (delta && !delta.endsWith("\n")) throw new Error("Incomplete idea record; drafts retained.");
  const input = delta.split("\n").filter(Boolean).map(l => JSON.parse(l) as Decision);
  const postChanges = ownerPostChanges(baseline.ownerPosts ?? "", ownerPostsText(dir));
  const names = readdirSync(join(dir, "notes")).filter(n => n.endsWith(".md") || n.endsWith(".note-meta.json"));
  const changed = names.filter(n => digest(ownedText(join(dir, "notes", n))) !== baseline.notes[n]);
  const { parseNoteMetadataUpdate, readNotes } = await import("./store");
  return withJournalLockAsync(target, signal, () => {
    signal.throwIfAborted();
    const journal = readJournal(target); requireJournalIntegrity(journal);
    if (postChanges.length && (!ownerReplyAuthorized(baseline, target) || postChanges.some(post => post.channel !== "telegram")))
      throw new Error("Only an authenticated Telegram reply can publish owner posts.");
    const preparePosts = (ideas: Decision[] = []) => {
      const ideaIds = new Set([...journal.ideas, ...ideas].map(idea => idea.id));
      if (postChanges.some(post => [post.ideaId, ...post.ideaIds ?? []].some(id => id && !ideaIds.has(id))))
        throw new Error("Owner post refers to an unknown idea; draft retained.");
      return ownerPostPublication(target, postChanges);
    };
    const committed = journal.receipts.find(r => r.journalKind === "publication_commit" && r.id === baseline.runId);
    if (committed) {
      if (!postChanges.length) throw new Error("Job already published; draft retained.");
      // A retry after the journal commit only needs the idempotent post merge.
      preparePosts()();
      const published = changed.flatMap(name => name.endsWith(".md") ? [name] :
        [parseNoteMetadataUpdate(ownedText(join(dir, "notes", name)))?.noteFile].filter((file): file is string => !!file));
      rmSync(dir, { recursive: true });
      return { published: [...new Set(published)], runId: baseline.runId };
    }
    const prior = [...journal.ideas];
    for (const idea of input) {
      assertJobIdeaAuthority(idea, baseline, target, prior.find(i => i.id === idea.amends));
      prior.push(idea);
    }
    for (const note of readNotes(dir).filter(n => changed.includes(n.file) || n.previousFiles?.some(f => changed.includes(f)))) {
      assertJobNoteAuthority(note, baseline, target);
    }
    for (const file of changed.filter(n => n.endsWith(".md"))) {
      const header = ownedText(join(dir, "notes", file)).match(/^---\n([\s\S]*?)\n---/);
      if (header && /^\s*betCardChoice:/m.test(header[1]!))
        assertJobNoteAuthority({ title: "", betCardChoice: true }, baseline, target);
    }
    const validated = validateIdeaDelta(target, journal.ideas, input);
    const publishPosts = preparePosts(validated);
    const bodies = new Map<string, string>(), metadataNotes: string[] = [];
    for (const name of changed) {
      const body = ownedText(join(dir, "notes", name));
      if (name.endsWith(".note-meta.json")) {
        const update = parseNoteMetadataUpdate(body);
        if (!update || baseline.notes[name] || !existsSync(join(dir, "notes", update.noteFile))) throw new Error("Invalid or rewritten note metadata; drafts retained.");
        metadataNotes.push(update.noteFile);
      } else if (!/^---\n[\s\S]*?\n---\n[\s\S]*\n$/.test(body)) throw new Error("Incomplete note; drafts retained.");
      const dest = join(target, "notes", name);
      if (existsSync(dest) && digest(ownedText(dest)) !== baseline.notes[name]) throw new Error("Concurrent note collision; drafts retained.");
      bodies.set(name, body);
    }
    mkdirSync(join(target, "notes"), { recursive: true, mode: 0o700 });
    if (lstatSync(join(target, "notes")).isSymbolicLink()) throw new Error("Invalid publication directory.");
    // The final journal receipt is the durable eligibility boundary. A failed
    // file publication cannot lend approval to its unpublished idea delta.
    for (const [name, body] of bodies) {
      signal.throwIfAborted();
      const pending = join(target, "notes", name + ".pending-" + crypto.randomUUID());
      const fd = openSync(pending, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { writeFileSync(fd, body); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(pending, join(target, "notes", name));
    }
    const noteFD = openSync(join(target, "notes"), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(noteFD); } finally { closeSync(noteFD); }
    signal.throwIfAborted();
    const rows = validated.map(i => ({ ...i, publicationId: baseline.runId }));
    const published = [...new Set([...changed.filter(n => n.endsWith(".md")), ...metadataNotes])];
    appendJournalRows(target, [...rows, receipt("publication_commit", { id: baseline.runId, invocationId: baseline.invocationId ?? baseline.runId, count: rows.length, hash: digest(rows.map(i => JSON.stringify(i) + "\n").join("")), notes: [...new Set([...changed, ...metadataNotes])].map(n => ({ file: n, hash: digest(ownedText(join(target, "notes", n))) })) })]);
    publishPosts();
    rmSync(dir, { recursive: true });
    return { published, runId: baseline.runId };
  });
}
