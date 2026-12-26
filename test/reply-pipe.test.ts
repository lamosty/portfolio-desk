import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT } from "../src/config";

test("large Claude image input survives a real pipe with a delayed reader", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-reply-pipe-"));
  try {
    const media = join(dir, "media"), context = join(dir, "context.json"), consumer = join(dir, "consumer.ts");
    mkdirSync(media);
    // Synthetic bytes exercise transport, not image decoding or a provider call.
    const image = Buffer.concat([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX1cAAAAASUVORK5CYII=", "base64"), Buffer.alloc(512 * 1024, 83)]);
    const path = join(media, "1700000000000-abcdef.png");
    writeFileSync(path, image);
    writeFileSync(context, JSON.stringify({ newMessages: [{ direction: "in", text: "Synthetic caption.", media: [{ path, kind: "image", mimeType: "image/png" }] }] }));
    writeFileSync(consumer, `import {createHash} from "node:crypto";
await new Promise(resolve=>setTimeout(resolve,100));
const raw=await Bun.stdin.text(),lines=raw.trim().split("\\n"),event=JSON.parse(lines[0]!);
const image=event.message.content.find((part:any)=>part.type==="image"),bytes=Buffer.from(image.source.data,"base64");
console.log(JSON.stringify({lines:lines.length,newline:raw.endsWith("\\n"),role:event.message.role,prompt:event.message.content[0].text,mime:image.source.media_type,bytes:bytes.length,hash:createHash("sha256").update(bytes).digest("hex")}));
`);
    // Bash connects the producer directly to the consumer: collecting stdout in
    // the parent would drain it too quickly to reproduce the early-exit loss.
    const child = Bun.spawn(["bash", "-o", "pipefail", "-c", '"$1" "$2" claude-input "$3" | "$1" "$4"', "reply-pipe", process.execPath, join(ROOT, "scripts/job-reply.ts"), context, consumer], {
      cwd: ROOT, stdin: new Blob(["Describe the synthetic image."]), stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(status).toBe(0);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({ lines: 1, newline: true, role: "user", prompt: "Describe the synthetic image.", mime: "image/png", bytes: image.length, hash: createHash("sha256").update(image).digest("hex") });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
