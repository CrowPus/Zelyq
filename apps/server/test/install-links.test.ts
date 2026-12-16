import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { gzipSync } from "node:zlib";
import {
  forgetUnpacked,
  installableFiles,
  iosApp,
  knownInstallable,
  parsePlist,
  readIpa,
  unpackedFile,
} from "../src/services/pipelines/installs.js";
import { SecretBox } from "../src/services/secrets.js";
import { bplist, profile, zip } from "./helpers/ipa.js";

/** Reading the apps out of a kept artifact (a .tar.gz), and the signatures install links carry. */

const tmp = path.join(os.tmpdir(), `zelyq-installs-${Date.now()}`);
after(() => fs.rm(tmp, { recursive: true, force: true }));

/** One tar header block, as tar writes it. */
function header(name: string, size: number, type: string, prefix = ""): Buffer {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, "utf8");
  block.write("0000644\0", 100);
  block.write("0000000\0", 108);
  block.write("0000000\0", 116);
  block.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  block.write("00000000000\0", 136);
  block.write(type, 156);
  block.write("ustar\u000000", 257);
  block.write(prefix, 345, 155, "utf8");
  block.fill(" ", 148, 156);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return block;
}

function entry(name: string, data: Buffer, type = "0", prefix = ""): Buffer {
  const pad = (512 - (data.length % 512)) % 512;
  return Buffer.concat([header(name, data.length, type, prefix), data, Buffer.alloc(pad)]);
}

function pax(pathValue: string): Buffer {
  const body = ` path=${pathValue}\n`;
  let length = body.length + 2;
  while (`${length}${body}`.length !== length) length += 1;
  return Buffer.from(`${length}${body}`);
}

async function archive(name: string, parts: Buffer[]): Promise<string> {
  await fs.mkdir(tmp, { recursive: true });
  const file = path.join(tmp, name);
  await fs.writeFile(file, gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)])));
  return file;
}

test("finds the apps in an artifact, by plain, prefixed, GNU and pax names", async () => {
  const big = randomBytes(700_000); // spans many reads
  const longName = `expo-build/android/${"a".repeat(120)}.apk`;
  const paxName = `expo-build/android/${"p".repeat(130)}-1.0.18-93.apk`;
  const file = await archive("mixed.tar.gz", [
    entry("expo-build/", Buffer.alloc(0), "5"),
    entry("./expo-build/android/shop-1.0.0-7.apk", big),
    entry("notes.txt", Buffer.from("not an app")),
    entry("ok.apk", Buffer.from("x"), "0", "deep/folder"),
    entry("././@LongLink", Buffer.from(`${longName}\0`), "L"),
    entry(longName.slice(0, 99), Buffer.from("long")),
    entry("PaxHeader/x", pax(paxName), "x"),
    entry("short.apk", Buffer.from("pax")),
    entry("empty.apk", Buffer.alloc(0)),
  ]);
  assert.equal(await knownInstallable(file), null);
  const found = await installableFiles(file);
  assert.deepEqual(
    found.map((f) => f.name),
    ["expo-build/android/shop-1.0.0-7.apk", "deep/folder/ok.apk", longName, paxName],
  );
  assert.equal(found[0]?.size, big.length);
  // Noted beside it: read again without the archive.
  assert.deepEqual(await knownInstallable(file), found);

  const first = found[0];
  assert.ok(first);
  const unpacked = await unpackedFile(file, first);
  assert.deepEqual(await fs.readFile(unpacked), big);
  assert.equal(path.extname(unpacked), ".apk");
  assert.equal(await unpackedFile(file, first), unpacked);
  const third = found[2];
  assert.ok(third);
  assert.equal((await fs.readFile(await unpackedFile(file, third))).toString(), "long");
  await assert.rejects(unpackedFile(file, { name: "missing.apk", size: 3 }));

  await forgetUnpacked(file);
  assert.equal(await knownInstallable(file), null);
});

test("an artifact with no app, or that is not an archive, offers nothing", async () => {
  const plain = await archive("plain.tar.gz", [entry("dist/out.txt", Buffer.from("built"))]);
  assert.deepEqual(await installableFiles(plain), []);
  const broken = path.join(tmp, "broken.tar.gz");
  await fs.writeFile(broken, "not gzip");
  await assert.rejects(installableFiles(broken));
});

test("a signature is good only for its own purpose, data and key", () => {
  const box = new SecretBox(randomBytes(32));
  const signature = box.sign("install-link", "pa_1.abc");
  assert.equal(signature.length, 32);
  assert.equal(box.verify("install-link", "pa_1.abc", signature), true);
  assert.equal(box.verify("install-link", "pa_2.abc", signature), false);
  assert.equal(box.verify("other-purpose", "pa_1.abc", signature), false);
  assert.equal(box.verify("install-link", "pa_1.abc", `${signature}x`), false);
  assert.equal(new SecretBox(randomBytes(32)).verify("install-link", "pa_1.abc", signature), false);
});

// ------------------------------------------------------------------ iPhone

const info = {
  CFBundleIdentifier: "com.acme.shop",
  CFBundleShortVersionString: "1.2.0",
  CFBundleVersion: "94",
  CFBundleDisplayName: "Shöp",
};

test("reads an iPhone app: its id, version, name and who may install it", () => {
  const adHoc = readIpa(
    zip({
      "Payload/Shop.app/Info.plist": bplist(info),
      "Payload/Shop.app/embedded.mobileprovision": profile(
        "<key>ProvisionedDevices</key><array><string>00008110-AAA</string><string>00008110-BBB</string></array>",
      ),
      "Payload/Shop.app/Shop": randomBytes(2000),
    }),
  );
  assert.deepEqual(adHoc, {
    bundleId: "com.acme.shop",
    version: "1.2.0",
    title: "Shöp",
    signing: "ad-hoc",
    devices: 2,
  });

  // An App Store build: a profile with no devices.
  const store = readIpa(
    zip({
      "Payload/Shop.app/Info.plist": bplist({
        CFBundleIdentifier: "com.acme.shop",
        CFBundleName: "Shop",
      }),
      "Payload/Shop.app/embedded.mobileprovision": profile(""),
    }),
  );
  assert.equal(store?.signing, "store");
  assert.equal(store?.title, "Shop");
  assert.equal(store?.version, "1.0");

  // An enterprise build, with an XML Info.plist.
  const enterprise = readIpa(
    zip({
      "Payload/Shop.app/Info.plist": Buffer.from(
        `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.acme.shop</string><key>UIDeviceFamily</key><array><integer>1</integer></array><key>CFBundleShortVersionString</key><string>2.0</string></dict></plist>`,
      ),
      "Payload/Shop.app/embedded.mobileprovision": profile(
        "<key>ProvisionsAllDevices</key><true/>",
      ),
    }),
  );
  assert.equal(enterprise?.signing, "enterprise");
  assert.equal(enterprise?.version, "2.0");

  assert.equal(readIpa(zip({ "readme.txt": Buffer.from("no app") })), null);
  assert.equal(readIpa(Buffer.from("not a zip at all")), null);
  assert.equal(parsePlist(Buffer.from("bplist00 broken")), null);
});

test("an .ipa in an artifact is offered, read once and noted", async () => {
  const ipa = zip({
    "Payload/Shop.app/Info.plist": bplist(info),
    "Payload/Shop.app/embedded.mobileprovision": profile(
      "<key>ProvisionedDevices</key><array><string>00008110-AAA</string></array>",
    ),
  });
  const file = await archive("ios.tar.gz", [
    entry("expo-build/ios/shop-1.2.0-94.ipa", ipa),
    entry("expo-build/android/shop-1.2.0-94.apk", Buffer.from("apk")),
  ]);
  const found = await installableFiles(file);
  assert.deepEqual(
    found.map((f) => f.name),
    ["expo-build/ios/shop-1.2.0-94.ipa", "expo-build/android/shop-1.2.0-94.apk"],
  );
  const first = found[0];
  assert.ok(first);
  const app = await iosApp(file, first);
  assert.equal(app?.devices, 1);
  // Noted: read again from the note, even with the unpacked file gone.
  await fs.rm(await unpackedFile(file, first));
  assert.deepEqual(await iosApp(file, first), app);
});
