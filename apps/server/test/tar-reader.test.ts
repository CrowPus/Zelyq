import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { readTarGzStream, TarTooLarge } from "../src/services/tar-reader.js";

/** The archive reader a skill install uses: read as it downloads, with limits that stop early. */

let tmp: string;
let archive: Buffer;
const LONG = `${"a-rather-long-folder-name/".repeat(8)}file.md`;

before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "zelyq-tar-"));
  const root = path.join(tmp, "src", "top");
  for (const [name, text] of Object.entries({
    "SKILL.md": "skill",
    [LONG]: "deep",
    "big.bin": "x".repeat(300_000),
  })) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
  }
  await fs.symlink("/etc/passwd", path.join(root, "link"));
  for (const format of ["pax", "gnu"]) {
    const out = path.join(tmp, `${format}.tar.gz`);
    execFileSync("tar", [`--format=${format}`, "-czf", out, "-C", path.join(tmp, "src"), "top"]);
  }
  archive = await fs.readFile(path.join(tmp, "pax.tar.gz"));
});
after(() => fs.rm(tmp, { recursive: true, force: true }));

/** The bytes in small pieces, the way a download arrives. */
async function* pieces(bytes: Buffer, size = 1000): AsyncIterable<Uint8Array> {
  for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
}
const roomy = { maxDownloadBytes: 10_000_000, maxUnpackedBytes: 10_000_000 };

test("files come out whole, long names included, in pax and GNU archives; links never", async () => {
  for (const format of ["pax", "gnu"]) {
    const bytes = await fs.readFile(path.join(tmp, `${format}.tar.gz`));
    const files = await readTarGzStream(pieces(bytes), () => true, roomy);
    const byName = new Map(files.map((file) => [file.path, file.bytes.toString()]));
    assert.equal(byName.get("top/SKILL.md"), "skill", format);
    assert.equal(byName.get(`top/${LONG}`), "deep", format);
    assert.equal(byName.get("top/big.bin")?.length, 300_000, format);
    assert.ok(!byName.has("top/link"), "a link is never a file");
  }
});

test("a file turned down is skipped without being kept", async () => {
  const files = await readTarGzStream(pieces(archive), (name) => !name.endsWith(".bin"), roomy);
  assert.deepEqual(files.map((file) => file.path).sort(), [`top/${LONG}`, "top/SKILL.md"].sort());
});

test("a download or an unpacked archive over its limit stops reading", async () => {
  await assert.rejects(
    readTarGzStream(pieces(archive), () => true, { ...roomy, maxDownloadBytes: 100 }),
    TarTooLarge,
  );
  // Small to download, huge unpacked: one 50MB file of zeros, read past even when skipped.
  const huge = path.join(tmp, "huge");
  await fs.mkdir(huge, { recursive: true });
  await fs.writeFile(path.join(huge, "zeros"), Buffer.alloc(50_000_000));
  execFileSync("tar", ["-czf", path.join(tmp, "bomb.tar.gz"), "-C", huge, "zeros"]);
  const bomb = await fs.readFile(path.join(tmp, "bomb.tar.gz"));
  assert.ok(bomb.length < 1_000_000);
  await assert.rejects(
    readTarGzStream(pieces(bomb, 64 * 1024), () => false, {
      ...roomy,
      maxUnpackedBytes: 1_000_000,
    }),
    TarTooLarge,
  );
});

test("a download that is not an archive is an error, not a hang", async () => {
  await assert.rejects(readTarGzStream(pieces(Buffer.from("not gzip at all")), () => true, roomy));
  // Cut short halfway.
  await assert.rejects(
    readTarGzStream(pieces(archive.subarray(0, archive.length / 2)), () => true, roomy),
  );
});
