export {};
process.env.DESK_DATA_DIR = process.argv[2]!;
const { startWebServer } = await import("../../src/web/server");
// @ts-expect-error The dashboard's browser JavaScript has no TypeScript declarations.
const { renderMarkdown } = await import("../../web/js/markdown.js");
const server = await startWebServer({ port: 0 });
try {
  const response = await fetch(`http://127.0.0.1:${server.port}/api/notes`);
  const note = (await response.json() as any).data.notes[0];
  console.log(JSON.stringify({ status: response.status, length: note.body.length, tail: note.body.slice(-23), renderedTail: renderMarkdown(note.body).includes("END OF SYNTHETIC REPORT") }));
} finally { await server.stop(true); }
