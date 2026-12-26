import { constants, openSync, closeSync, fstatSync, lstatSync, fchmodSync, ftruncateSync, writeSync, fsyncSync, readFileSync } from "node:fs";
import { resolve, dirname, basename, parse, join } from "node:path";

function parentDescriptor(path: string) {
  const root = parse(path).root; let fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    for (const part of dirname(path).slice(root.length).split("/").filter(Boolean)) {
      const next = openSync(join("/proc/self/fd", String(fd), part), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      closeSync(fd); fd = next;
    }
    return fd;
  } catch (e) { closeSync(fd); throw e; }
}
export function readPageHand(file: string) {
  const path = resolve(file), directory = parentDescriptor(path), anchor = join("/proc/self/fd", String(directory), basename(path));
  let fd: number | undefined;
  try {
    fd = openSync(anchor, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const s = fstatSync(fd); if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.() || s.size > 65536) throw new Error("Hand input unavailable.");
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally { if (fd !== undefined) closeSync(fd); closeSync(directory); }
}
/** Verify the owned destination inode before any truncate/mode/write operation. */
export function writePageFile(file: string, html: string) {
  const path = resolve(file), directory = parentDescriptor(path), anchor = join("/proc/self/fd", String(directory), basename(path));
  let fd: number | undefined;
  try {
    fd = openSync(anchor, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    const check = () => { const s = fstatSync(fd!), entry = lstatSync(anchor);
      if (!s.isFile() || s.uid !== process.getuid?.() || s.nlink !== 1 || !entry.isFile() || entry.dev !== s.dev || entry.ino !== s.ino) throw new Error("Page destination unavailable."); };
    check(); fchmodSync(fd, 0o600); check(); ftruncateSync(fd, 0);
    const bytes = Buffer.from(html); let offset = 0;
    while (offset < bytes.length) { check(); offset += writeSync(fd, bytes, offset, bytes.length - offset); }
    fsyncSync(fd); return path;
  } finally { if (fd !== undefined) closeSync(fd); closeSync(directory); }
}
