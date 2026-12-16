import { randomBytes } from "node:crypto";
import { deflateRawSync } from "node:zlib";

/** Building iPhone apps (.ipa files) for tests: a zip with an Info.plist and a profile. */

/** A zip, as an .ipa is: each file deflated, with a central directory. */
export function zip(files: Record<string, Buffer>): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const packed = deflateRawSync(data);
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, packed);
    central.push(entry, nameBytes);
    offset += 30 + nameBytes.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** A binary property list of one dictionary of strings, as Xcode writes Info.plist. */
export function bplist(dict: Record<string, string>): Buffer {
  const strings = [...Object.keys(dict), ...Object.values(dict)];
  const objects: Buffer[] = [Buffer.from([0xd0 | Object.keys(dict).length])];
  objects[0] = Buffer.concat([objects[0] as Buffer, Buffer.from(strings.map((_, i) => i + 1))]);
  for (const text of strings) {
    const ascii = [...text].every((char) => char.charCodeAt(0) < 0x80);
    const body = ascii ? Buffer.from(text, "latin1") : Buffer.from(text, "utf16le").swap16();
    const length = ascii ? body.length : body.length / 2;
    const marker = (ascii ? 0x50 : 0x60) | Math.min(length, 0x0f);
    const head = length < 0x0f ? [marker] : [marker, 0x10, length];
    objects.push(Buffer.concat([Buffer.from(head), body]));
  }
  const offsets: number[] = [];
  let at = 8;
  for (const object of objects) {
    offsets.push(at);
    at += object.length;
  }
  const table = Buffer.alloc(objects.length * 2);
  for (const [i, offset] of offsets.entries()) table.writeUInt16BE(offset, i * 2);
  const trailer = Buffer.alloc(32);
  trailer[6] = 2;
  trailer[7] = 1;
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(0n, 16);
  trailer.writeBigUInt64BE(BigInt(at), 24);
  return Buffer.concat([Buffer.from("bplist00"), ...objects, table, trailer]);
}

/** A provisioning profile: a signed envelope around an XML plist. */
export function profile(inner: string): Buffer {
  return Buffer.concat([
    randomBytes(64),
    Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>AppIDName</key><string>Shop &amp; Co</string>
  <key>DER-Encoded-Profile</key><data>MIIN
  AAAA</data>
  <key>CreationDate</key><date>2026-12-01T10:00:00Z</date>
  ${inner}
  <key>TimeToLive</key><integer>365</integer>
</dict></plist>`),
    randomBytes(64),
  ]);
}

/** An ad hoc .ipa for the given number of registered iPhones. */
export function adHocIpa(devices = 1): Buffer {
  return zip({
    "Payload/Shop.app/Info.plist": bplist({
      CFBundleIdentifier: "com.acme.shop",
      CFBundleShortVersionString: "1.2.0",
      CFBundleVersion: "94",
      CFBundleDisplayName: "Shop",
    }),
    "Payload/Shop.app/embedded.mobileprovision": profile(
      `<key>ProvisionedDevices</key><array>${Array.from({ length: devices }, (_, i) => `<string>00008110-${i}</string>`).join("")}</array>`,
    ),
  });
}
