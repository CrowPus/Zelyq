import { createGunzip } from "node:zlib";

export interface TarFile {
  path: string;
  bytes: Buffer;
}

export class TarTooLarge extends Error {}

/**
 * The regular files in a gzipped tar archive, as GitHub serves a repository: ustar headers, with
 * pax headers (or GNU `L` records) for long names. Links, devices and folders are left out, and so
 * is any file `keep` turns down (checked on its name and size before its bytes are kept).
 *
 * Read as the download arrives, a piece at a time: nothing waits for the whole archive, nothing
 * blocks the server while it unpacks, and it stops with `TarTooLarge` the moment the download
 * passes `maxDownloadBytes` or the unpacked archive passes `maxUnpackedBytes`.
 */
export async function readTarGzStream(
  source: AsyncIterable<Uint8Array>,
  keep: (path: string, size: number) => boolean,
  limits: { maxDownloadBytes: number; maxUnpackedBytes: number },
): Promise<TarFile[]> {
  const parser = new TarParser(keep);
  const gunzip = createGunzip();
  let downloaded = 0;
  let unpacked = 0;
  let stopped = false;
  // Feeds the download into gunzip; ends when the download does, or when reading stops.
  void (async () => {
    try {
      for await (const chunk of source) {
        if (stopped) break;
        downloaded += chunk.byteLength;
        if (downloaded > limits.maxDownloadBytes) throw new TarTooLarge();
        if (!gunzip.write(chunk)) {
          await new Promise<void>((resolve) => {
            const go = () => {
              gunzip.off("drain", go);
              gunzip.off("close", go);
              resolve();
            };
            gunzip.on("drain", go);
            gunzip.on("close", go);
          });
        }
      }
      if (!stopped) gunzip.end();
    } catch (error) {
      gunzip.destroy(error as Error);
    }
  })();
  try {
    for await (const chunk of gunzip as AsyncIterable<Buffer>) {
      unpacked += chunk.length;
      if (unpacked > limits.maxUnpackedBytes) throw new TarTooLarge();
      if (parser.push(chunk)) break;
    }
  } finally {
    stopped = true;
    gunzip.destroy();
  }
  return parser.files;
}

/** A tar stream, parsed as its bytes come; `push` returns true at the archive's end. */
class TarParser {
  readonly files: TarFile[] = [];
  private pending: Buffer = Buffer.alloc(0);
  private longName: string | null = null;
  /** The entry whose data is being read (or skipped), or null between entries. */
  private entry: {
    name: string;
    type: string;
    size: number;
    /** Its data plus padding to the next 512-byte block. */
    padded: number;
    keep: boolean;
    /** Skipped bytes still to pass. */
    left: number;
  } | null = null;
  private done = false;

  constructor(private readonly keep: (path: string, size: number) => boolean) {}

  push(chunk: Buffer): boolean {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    while (!this.done) {
      if (!this.entry) {
        if (this.pending.length < 512) break;
        const header = this.pending.subarray(0, 512);
        this.pending = this.pending.subarray(512);
        if (header.every((byte) => byte === 0)) {
          this.done = true;
          break;
        }
        const size = octal(header.subarray(124, 136));
        if (!Number.isFinite(size) || size < 0) {
          this.done = true;
          break;
        }
        const type = String.fromCharCode(header[156] ?? 0);
        const meta = type === "x" || type === "L" || type === "g";
        const name = meta ? "" : (this.longName ?? ustarName(header));
        if (!meta) this.longName = null;
        const regular = type === "0" || type === "\0";
        // A pax or long-name record over 1MB is not a name: skip it rather than hold it.
        const keep = meta ? size <= 1024 * 1024 : regular && this.keep(name, size);
        const padded = Math.ceil(size / 512) * 512;
        this.entry = { name, type, size, padded, keep, left: padded };
      }
      const entry = this.entry;
      if (!entry.keep) {
        // Skipped data is dropped as it passes, never held.
        const drop = Math.min(entry.left, this.pending.length);
        this.pending = this.pending.subarray(drop);
        entry.left -= drop;
        if (entry.left > 0) break;
        this.entry = null;
        continue;
      }
      if (this.pending.length < entry.padded) break;
      const data = Buffer.from(this.pending.subarray(0, entry.size));
      this.pending = this.pending.subarray(entry.padded);
      this.entry = null;
      if (entry.type === "x") this.longName = paxPath(data) ?? this.longName;
      else if (entry.type === "L") this.longName = data.toString("utf8").replace(/\0.*$/s, "");
      else if (entry.type !== "g") this.files.push({ path: entry.name, bytes: data });
    }
    return this.done;
  }
}

function octal(field: Buffer): number {
  const text = field.toString("ascii").replace(/\0.*$/s, "").trim();
  return text ? Number.parseInt(text, 8) : 0;
}

function ustarName(header: Buffer): string {
  const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/s, "");
  const magic = header.subarray(257, 263).toString("ascii");
  const prefix = magic.startsWith("ustar")
    ? header.subarray(345, 500).toString("utf8").replace(/\0.*$/s, "")
    : "";
  return prefix ? `${prefix}/${name}` : name;
}

/** The `path` record of a pax header ("<length> path=<value>\n" records). */
function paxPath(data: Buffer): string | null {
  let at = 0;
  let found: string | null = null;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    if (space === -1) break;
    const length = Number.parseInt(data.subarray(at, space).toString("ascii"), 10);
    if (!Number.isFinite(length) || length <= 0) break;
    const record = data.subarray(space + 1, at + length - 1).toString("utf8");
    if (record.startsWith("path=")) found = record.slice(5);
    at += length;
  }
  return found;
}
