import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createGunzip } from "node:zlib";

/**
 * Apps a phone can install straight from a run: the `.apk` files inside a kept
 * artifact (a `.tar.gz`). What an artifact holds is read once and noted beside
 * it, in `<artifact>.d/`; a file asked for is unpacked there once and served
 * from disk. Removing the artifact's folder removes all of it.
 */

export interface PackedFile {
  /** Its path inside the artifact. */
  name: string;
  size: number;
}

const BLOCK = 512;
const INSTALLABLE = /\.apk$/i;
const LISTING = "files.json";

const folderOf = (artifactPath: string) => `${artifactPath}.d`;

function field(header: Buffer, start: number, end: number): string {
  const raw = header.subarray(start, end);
  const zero = raw.indexOf(0);
  return raw.subarray(0, zero < 0 ? raw.length : zero).toString("utf8");
}

function number(header: Buffer, start: number, end: number): number {
  // GNU tar writes large sizes in base 256, flagged by the top bit.
  if ((header[start] ?? 0) & 0x80) {
    let value = 0;
    for (let i = start + 1; i < end; i++) value = value * 256 + (header[i] ?? 0);
    return value;
  }
  const text = field(header, start, end).trim();
  return text ? Number.parseInt(text, 8) : 0;
}

/** The `path` of a pax extended header, if it sets one. */
function paxPath(data: Buffer): string | null {
  let at = 0;
  let found: string | null = null;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    if (space < 0) break;
    const length = Number.parseInt(data.subarray(at, space).toString("utf8"), 10);
    if (!length || length < 0) break;
    const record = data.subarray(space + 1, at + length - 1).toString("utf8");
    const equals = record.indexOf("=");
    if (record.slice(0, equals) === "path") found = record.slice(equals + 1);
    at += length;
  }
  return found;
}

type Sink = (chunk: Buffer) => Promise<void> | void;

/**
 * Reads a `.tar.gz` from start to end, offering each regular file to `visit`.
 * A sink it returns gets the file's bytes; `true` from `done` stops the walk
 * after that file.
 */
export async function walkTarGz(
  archive: string,
  visit: (file: PackedFile) => Sink | null,
  done: () => boolean = () => false,
): Promise<void> {
  const input = createReadStream(archive);
  const stream = input.pipe(createGunzip());
  let pending: Buffer = Buffer.alloc(0);
  let state:
    | { kind: "header" }
    | {
        kind: "data";
        left: number;
        pad: number;
        sink: Sink | null;
        meta: "L" | "x" | null;
        collected: Buffer[];
      } = { kind: "header" };
  let nextName: string | null = null;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      pending = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
      for (;;) {
        if (state.kind === "header") {
          if (pending.length < BLOCK) break;
          const header = pending.subarray(0, BLOCK);
          pending = pending.subarray(BLOCK);
          if (header.every((byte) => byte === 0)) continue;
          const size = number(header, 124, 136);
          const type = header[156] === 0 ? "0" : String.fromCharCode(header[156] ?? 48);
          let name = field(header, 0, 100);
          if (field(header, 257, 262) === "ustar") {
            const prefix = field(header, 345, 500);
            if (prefix) name = `${prefix}/${name}`;
          }
          const pad = (BLOCK - (size % BLOCK)) % BLOCK;
          if (type === "L" || type === "x") {
            state = { kind: "data", left: size, pad, sink: null, meta: type, collected: [] };
            continue;
          }
          if (nextName) name = nextName;
          nextName = null;
          const regular = type === "0" || type === "7";
          const sink = regular ? visit({ name: name.replace(/^\.\//, ""), size }) : null;
          state = { kind: "data", left: size, pad, sink, meta: null, collected: [] };
          continue;
        }
        if (state.left > 0) {
          if (pending.length === 0) break;
          const piece = pending.subarray(0, Math.min(state.left, pending.length));
          pending = pending.subarray(piece.length);
          state.left -= piece.length;
          if (state.sink) await state.sink(piece);
          if (state.meta) state.collected.push(Buffer.from(piece));
          if (state.left > 0) continue;
        }
        if (pending.length < state.pad) break;
        pending = pending.subarray(state.pad);
        if (state.meta === "L") nextName = field(Buffer.concat(state.collected), 0, Infinity);
        if (state.meta === "x") nextName = paxPath(Buffer.concat(state.collected)) ?? nextName;
        const finished = state.sink !== null;
        state = { kind: "header" };
        if (finished && done()) return;
      }
    }
  } finally {
    input.destroy();
    stream.destroy();
  }
}

/** The files in an artifact a phone can install, read once and then from the note beside it. */
export async function installableFiles(artifact: string): Promise<PackedFile[]> {
  const listing = path.join(folderOf(artifact), LISTING);
  const noted = await fs.readFile(listing, "utf8").catch(() => null);
  if (noted !== null) {
    try {
      return JSON.parse(noted) as PackedFile[];
    } catch {
      // Read it again below.
    }
  }
  const found: PackedFile[] = [];
  await walkTarGz(artifact, (file) => {
    if (INSTALLABLE.test(file.name) && file.size > 0) found.push(file);
    return null;
  });
  await fs.mkdir(folderOf(artifact), { recursive: true });
  await fs.writeFile(listing, JSON.stringify(found));
  return found;
}

/** What the artifact is known to hold, without reading it: null when it was never read. */
export async function knownInstallable(artifact: string): Promise<PackedFile[] | null> {
  const noted = await fs.readFile(path.join(folderOf(artifact), LISTING), "utf8").catch(() => null);
  if (noted === null) return null;
  try {
    return JSON.parse(noted) as PackedFile[];
  } catch {
    return null;
  }
}

/** One file of an artifact, unpacked beside it (once), as a path on disk. */
export async function unpackedFile(artifact: string, file: PackedFile): Promise<string> {
  const folder = folderOf(artifact);
  const hash = createHash("sha256").update(file.name).digest("hex").slice(0, 16);
  const target = path.join(folder, `${hash}${path.extname(file.name).toLowerCase()}`);
  const stat = await fs.stat(target).catch(() => null);
  if (stat?.size === file.size) return target;
  await fs.mkdir(folder, { recursive: true });
  const partial = `${target}.${process.pid}.${Date.now()}.part`;
  const output = createWriteStream(partial);
  let found = false;
  try {
    await walkTarGz(
      artifact,
      (entry) => {
        if (entry.name !== file.name) return null;
        found = true;
        return (chunk) =>
          output.write(chunk)
            ? undefined
            : new Promise<void>((resolve) => output.once("drain", () => resolve()));
      },
      () => found,
    );
    await new Promise<void>((resolve, reject) =>
      output.end((error?: Error | null) => (error ? reject(error) : resolve())),
    );
    if (!found) throw new Error(`${file.name} is not in the artifact.`);
    await fs.rename(partial, target);
    return target;
  } catch (error) {
    output.destroy();
    await fs.rm(partial, { force: true });
    throw error;
  }
}

/** Removes what was read or unpacked beside an artifact. */
export async function forgetUnpacked(artifact: string): Promise<void> {
  await fs.rm(folderOf(artifact), { recursive: true, force: true });
}
