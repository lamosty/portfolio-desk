import { dlopen, FFIType } from "bun:ffi";

const SYMBOLS = { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } } as const;
let lib: ReturnType<typeof dlopen<typeof SYMBOLS>> | undefined;

export function flockLibraries(platform: NodeJS.Platform = process.platform): string[] {
  return platform === "darwin" ? ["libc.dylib", "libSystem.B.dylib"] : ["libc.so.6"];
}

function openFlock() {
  let last: unknown;
  for (const name of flockLibraries()) {
    try { return dlopen(name, SYMBOLS); } catch (error) { last = error; }
  }
  throw last;
}

export const isFlockLoaded = () => lib !== undefined;

// Load libc only when a lock is taken so read-only imports never dlopen at module load.
export function osFlock(fd: number, operation: number): number {
  return (lib ??= openFlock()).symbols.flock(fd, operation);
}
