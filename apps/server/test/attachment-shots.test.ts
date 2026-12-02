import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { AttachmentService } from "../src/services/attachments.js";

/**
 * Screenshots the agent takes for the person come by themselves, many a turn: only pictures are
 * kept, and only the newest few per app, so they never fill a team's storage.
 */

const dir = path.join(os.tmpdir(), `zelyq-shots-${Date.now()}`);
after(() => fs.rm(dir, { recursive: true, force: true }));
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString("base64");

test("only picture types are kept: served inline on the app's address, nothing else may be", async () => {
  const attachments = new AttachmentService(dir);
  const page = await attachments.storeShot("prj_a", {
    width: 375,
    height: 800,
    mimeType: "text/html",
    data: Buffer.from("<script>alert(1)</script>").toString("base64"),
  });
  assert.equal(page, null);
  const shot = await attachments.storeShot("prj_a", {
    width: 375,
    height: 800,
    mimeType: "image/jpeg",
    data: jpeg,
  });
  assert.equal((await attachments.get("prj_a", shot?.id ?? ""))?.ref.mimeType, "image/jpeg");
});

test("only the newest 40 screenshots of an app are kept; what people attached is untouched", async () => {
  const attachments = new AttachmentService(dir);
  const theirs = await attachments.store("prj_b", {
    filename: "logo.png",
    mimeType: "image/png",
    data: jpeg,
  });
  const ids: string[] = [];
  for (let i = 0; i < 45; i++) {
    const shot = await attachments.storeShot("prj_b", {
      width: 1280,
      height: 800,
      mimeType: "image/jpeg",
      data: jpeg,
    });
    ids.push(shot?.id ?? "");
    // Distinct times, so "newest" means something on fast disks.
    await new Promise((r) => setTimeout(r, 5));
  }
  const kept = await Promise.all(ids.map((id) => attachments.get("prj_b", id)));
  assert.equal(kept.filter(Boolean).length, 40);
  assert.equal(kept.slice(0, 5).filter(Boolean).length, 0, "the oldest went first");
  assert.ok(await attachments.get("prj_b", theirs.id), "a person's own attachment stays");
});
