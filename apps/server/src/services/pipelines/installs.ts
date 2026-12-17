import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createGunzip, inflateRawSync } from "node:zlib";

/**
 * Apps a phone can install straight from a run: the `.apk` and `.ipa` files
 * inside a kept artifact (a `.tar.gz`). What an artifact holds is read once and noted beside
 * it, in `<artifact>.d/`; a file asked for is unpacked there once and served
 * from disk. Removing the artifact's folder removes all of it.
 */

export interface PackedFile {
  /** Its path inside the artifact. */
  name: string;
  size: number;
}

const BLOCK = 512;
const INSTALLABLE = /\.(apk|ipa)$/i;
/** Apps an artifact may hold: for a phone (.apk, .ipa), or for a store (.aab). */
const APPS = /\.(apk|ipa|aab)$/i;
// Renamed when what is listed grew (iPhone apps, then store bundles), so older notes are read again.
const LISTING = "apps.json";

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

/** The apps in an artifact, read once and then from the note beside it. */
async function appFiles(artifact: string): Promise<PackedFile[]> {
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
    if (APPS.test(file.name) && file.size > 0) found.push(file);
    return null;
  });
  await fs.mkdir(folderOf(artifact), { recursive: true });
  await fs.writeFile(listing, JSON.stringify(found));
  return found;
}

/** The files in an artifact a phone can install. */
export async function installableFiles(artifact: string): Promise<PackedFile[]> {
  return (await appFiles(artifact)).filter((file) => INSTALLABLE.test(file.name));
}

/** The app bundles (.aab) in an artifact, for a store. */
export async function storeBundles(artifact: string): Promise<PackedFile[]> {
  return (await appFiles(artifact)).filter((file) => /\.aab$/i.test(file.name));
}

/** What the artifact is known to hold, without reading it: null when it was never read. */
export async function knownInstallable(artifact: string): Promise<PackedFile[] | null> {
  const noted = await fs.readFile(path.join(folderOf(artifact), LISTING), "utf8").catch(() => null);
  if (noted === null) return null;
  try {
    return (JSON.parse(noted) as PackedFile[]).filter((file) => INSTALLABLE.test(file.name));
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

// ------------------------------------------------------------------ iPhone

/** What an iPhone needs to know about an `.ipa` before it installs it. */
export interface IosApp {
  bundleId: string;
  version: string;
  title: string;
  /**
   * Who may install it, from its provisioning profile: `"ad-hoc"` (the iPhones
   * registered for it, `devices` of them), `"enterprise"` (any), or `"store"`
   * (none: an App Store build installs through TestFlight).
   */
  signing: "ad-hoc" | "enterprise" | "store";
  devices: number;
}

const iosAppNote = (file: PackedFile) =>
  `${createHash("sha256").update(file.name).digest("hex").slice(0, 16)}.ios.json`;

/** An `.ipa` in an artifact, read once (bundle id, version, signing) and noted beside it. */
export async function iosApp(artifact: string, file: PackedFile): Promise<IosApp | null> {
  const note = path.join(folderOf(artifact), iosAppNote(file));
  const noted = await fs.readFile(note, "utf8").catch(() => null);
  if (noted !== null) {
    try {
      return JSON.parse(noted) as IosApp | null;
    } catch {
      // Read it again below.
    }
  }
  const ipa = await unpackedFile(artifact, file);
  const app = readIpa(await fs.readFile(ipa));
  await fs.writeFile(note, JSON.stringify(app));
  return app;
}

/** Reads an `.ipa` (a zip): its app's Info.plist and provisioning profile. Null when it is not one. */
export function readIpa(zip: Buffer): IosApp | null {
  const entries = zipEntries(zip);
  const info = entries.find((entry) => /^Payload\/[^/]+\.app\/Info\.plist$/.test(entry.name));
  if (!info) return null;
  const plist = parsePlist(zipEntry(zip, info));
  const text = (key: string) => {
    const value = plist?.[key];
    return typeof value === "string" && value.trim() ? value.trim() : null;
  };
  const bundleId = text("CFBundleIdentifier");
  if (!bundleId) return null;
  const appFolder = info.name.slice(0, -"Info.plist".length);
  const profileEntry = entries.find(
    (entry) => entry.name === `${appFolder}embedded.mobileprovision`,
  );
  // The profile is a signed envelope around a plain XML plist: read the plist from inside it.
  const profile = profileEntry ? zipEntry(zip, profileEntry).toString("latin1") : "";
  const xml = profile.slice(profile.indexOf("<?xml"), profile.indexOf("</plist>") + 8);
  const provisioned = profile ? parsePlist(Buffer.from(xml, "latin1")) : null;
  const devices = provisioned?.ProvisionedDevices;
  const signing =
    provisioned?.ProvisionsAllDevices === true
      ? "enterprise"
      : Array.isArray(devices)
        ? "ad-hoc"
        : "store";
  return {
    bundleId,
    version: text("CFBundleShortVersionString") ?? text("CFBundleVersion") ?? "1.0",
    title: text("CFBundleDisplayName") ?? text("CFBundleName") ?? bundleId,
    signing,
    devices: Array.isArray(devices) ? devices.length : 0,
  };
}

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  localHeader: number;
}

/** The entries of a zip, from its central directory. */
function zipEntries(zip: Buffer): ZipEntry[] {
  let end = -1;
  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 0xffff); at--) {
    if (zip.readUInt32LE(at) === 0x06054b50) {
      end = at;
      break;
    }
  }
  if (end < 0) return [];
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const entries: ZipEntry[] = [];
  for (let i = 0; i < count && at + 46 <= zip.length; i++) {
    if (zip.readUInt32LE(at) !== 0x02014b50) break;
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    entries.push({
      name: zip.subarray(at + 46, at + 46 + nameLength).toString("utf8"),
      method: zip.readUInt16LE(at + 10),
      compressedSize: zip.readUInt32LE(at + 20),
      localHeader: zip.readUInt32LE(at + 42),
    });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function zipEntry(zip: Buffer, entry: ZipEntry): Buffer {
  const at = entry.localHeader;
  const start = at + 30 + zip.readUInt16LE(at + 26) + zip.readUInt16LE(at + 28);
  const data = zip.subarray(start, start + entry.compressedSize);
  return entry.method === 8 ? inflateRawSync(data) : Buffer.from(data);
}

type PlistValue = string | number | boolean | null | PlistValue[] | { [key: string]: PlistValue };

/** A property list's top dictionary, binary or XML. Null when it is neither. */
export function parsePlist(data: Buffer): Record<string, PlistValue> | null {
  try {
    const top =
      data.subarray(0, 8).toString("latin1") === "bplist00"
        ? parseBinaryPlist(data)
        : parseXmlPlist(data.toString("utf8"));
    return top && typeof top === "object" && !Array.isArray(top) ? top : null;
  } catch {
    return null;
  }
}

function parseBinaryPlist(data: Buffer): PlistValue {
  const trailer = data.subarray(data.length - 32);
  const offsetSize = trailer[6] ?? 1;
  const refSize = trailer[7] ?? 1;
  const count = Number(trailer.readBigUInt64BE(8));
  const topObject = Number(trailer.readBigUInt64BE(16));
  const table = Number(trailer.readBigUInt64BE(24));
  const uint = (at: number, size: number) => {
    let value = 0;
    for (let i = 0; i < size; i++) value = value * 256 + (data[at + i] ?? 0);
    return value;
  };
  const offsetOf = (ref: number) => uint(table + ref * offsetSize, offsetSize);
  const read = (ref: number, depth: number): PlistValue => {
    if (ref >= count || depth > 32) return null;
    let at = offsetOf(ref);
    const marker = data[at] ?? 0;
    const kind = marker >> 4;
    let length = marker & 0x0f;
    at += 1;
    if ([0x4, 0x5, 0x6, 0xa, 0xd].includes(kind) && length === 0x0f) {
      const size = 1 << ((data[at] ?? 0) & 0x0f);
      length = uint(at + 1, size);
      at += 1 + size;
    }
    switch (kind) {
      case 0x0:
        return marker === 0x09 ? true : marker === 0x08 ? false : null;
      case 0x1:
        return uint(at, 1 << length);
      case 0x5:
        return data.subarray(at, at + length).toString("latin1");
      case 0x6:
        return data
          .subarray(at, at + length * 2)
          .swap16()
          .toString("utf16le");
      case 0xa:
        return Array.from({ length }, (_, i) => read(uint(at + i * refSize, refSize), depth + 1));
      case 0xd: {
        const dict: Record<string, PlistValue> = {};
        for (let i = 0; i < length; i++) {
          const key = read(uint(at + i * refSize, refSize), depth + 1);
          if (typeof key === "string")
            dict[key] = read(uint(at + (length + i) * refSize, refSize), depth + 1);
        }
        return dict;
      }
      default:
        return null;
    }
  };
  return read(topObject, 0);
}

function parseXmlPlist(xml: string): PlistValue {
  const tokens =
    xml.match(/<(\/?)(dict|array|key|string|integer|real|date|data|true|false)(\/?)>([^<]*)/g) ??
    [];
  let at = 0;
  const decodeEntities = (text: string) =>
    text
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, "&");
  const value = (depth: number): PlistValue => {
    const token = tokens[at++] ?? "";
    const [, closing, tag, selfClosing, text = ""] = /<(\/?)(\w+)(\/?)>([^<]*)/.exec(token) ?? [];
    if (closing || depth > 32) return null;
    if (tag === "true") return true;
    if (tag === "false") return false;
    if (tag === "string") return selfClosing ? "" : decodeEntities(text);
    if (tag === "integer" || tag === "real") return Number(text);
    if (tag === "date" || tag === "data") return selfClosing ? "" : text.trim();
    if (tag === "array") {
      const list: PlistValue[] = [];
      if (selfClosing) return list;
      while (at < tokens.length && !tokens[at]?.startsWith("</array")) {
        if (/^<\/(string|integer|real|date|data|key)>/.test(tokens[at] ?? "")) {
          at++;
          continue;
        }
        list.push(value(depth + 1));
      }
      at++;
      return list;
    }
    if (tag === "dict") {
      const dict: Record<string, PlistValue> = {};
      if (selfClosing) return dict;
      while (at < tokens.length && !tokens[at]?.startsWith("</dict")) {
        const token = tokens[at++] ?? "";
        if (!token.startsWith("<key>")) continue;
        const key = decodeEntities(token.slice(5));
        while (/^<\/(key|string|integer|real|date|data)>/.test(tokens[at] ?? "")) at++;
        dict[key] = value(depth + 1);
      }
      at++;
      return dict;
    }
    return null;
  };
  while (at < tokens.length && !tokens[at]?.startsWith("<dict")) at++;
  return value(0);
}
