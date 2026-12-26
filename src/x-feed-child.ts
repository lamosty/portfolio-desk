import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { config, ROOT } from "./config";
import { hasNativeXRead, readXFeed, xFeedSummary, type readXImage, type XReadArgs } from "./data/x-feed-read";

/** Resolve on every call: an old parent follows the current collector release. */
export function xFeedReleaseRoot(tree = ROOT): string {
  if (process.env.DESK_RELEASE_ROOT) return resolve(process.env.DESK_RELEASE_ROOT);
  const runtime = basename(dirname(tree)) === ".desk-runtime" ? dirname(tree) : join(tree, ".desk-runtime");
  const current = join(runtime, "current");
  // An older release may lack the helper entry script. Use this tree in that case
  // so image reads can still start their child process.
  return existsSync(join(current, "scripts/x-feed-child.ts")) ? current : tree;
}

type Results = {
  read: Awaited<ReturnType<typeof readXFeed>>;
  summary: Awaited<ReturnType<typeof xFeedSummary>>;
  image: Awaited<ReturnType<typeof readXImage>>;
};
type Operation = keyof Results;
const helperFailure = (op: Operation, reason: string) => {
  const unavailable = `The X ${op === "read" ? "read" : op === "summary" ? "summary" : "image"} helper ${reason}; no posts were marked read.`;
  return op === "image" ? { content: [{ type: "text" as const, text: unavailable }], isError: true } : { ...(op === "summary" ? { enabled: true } : {}), unavailable };
};

export async function runXFeedChild<O extends Operation>(op: O, args: unknown, root: string, signal = new AbortController().signal): Promise<Results[O]> {
  if (signal.aborted) return helperFailure(op, "was cancelled") as Results[O];
  let child: Bun.Subprocess<Blob, "pipe", "ignore">;
  try {
    const released = xFeedReleaseRoot();
    child = Bun.spawn([process.execPath, join(released, "scripts/x-feed-child.ts")], {
      cwd: released, env: { ...process.env }, stdin: new Blob([JSON.stringify({ op, args, root })]), stdout: "pipe", stderr: "ignore",
    });
  } catch { return helperFailure(op, "could not start") as Results[O]; }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: () => void = () => {};
  const stopped = new Promise<Results[O]>(resolve => {
    const stop = (reason: string) => { child.kill("SIGKILL"); resolve(helperFailure(op, reason) as Results[O]); };
    abort = () => stop("was cancelled");
    timer = setTimeout(() => stop("timed out after 40 seconds"), 40000);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  const completed = (async () => {
    try {
      const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
      if (code !== 0) return helperFailure(op, "exited unsuccessfully") as Results[O];
      try {
        const result = JSON.parse(output);
        if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error();
        return result as Results[O];
      } catch { return helperFailure(op, "returned invalid JSON") as Results[O]; }
    } catch { return helperFailure(op, "could not complete") as Results[O]; }
  })();
  try { return await Promise.race([completed, stopped]); }
  finally { clearTimeout(timer); signal.removeEventListener("abort", abort); }
}

export function releasedXFeedRead(args: XReadArgs, root = config().dataDir, signal?: AbortSignal) {
  return args.purpose === undefined ? runXFeedChild("read", args, root, signal) : readXFeed(args, root, signal);
}
export function releasedXFeedSummary(root = config().dataDir, signal?: AbortSignal) {
  return hasNativeXRead(root) ? xFeedSummary(root, signal) : runXFeedChild("summary", {}, root, signal);
}
export function releasedXImage(args: Parameters<typeof readXImage>[0], root = config().dataDir, signal?: AbortSignal) {
  return runXFeedChild("image", args, root, signal);
}
