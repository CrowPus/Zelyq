import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { readStoreKit, type StoreKit, type StoreShot } from "@zelyq/core";
import { within } from "../storage/within.js";

/** An image a person added: `03-own-k2x9f1.png`. */
const OWN_FILE = /^\d{2}-own-[a-z0-9-]+\.(png|jpg)$/;

/**
 * Where each app's store kit is kept: application data beside the database,
 * like Studio's images, never inside the app's own files (Ops never changes
 * an app's code, and a listing is not code).
 *
 *   <root>/<projectId>/kit.json
 *   <root>/<projectId>/shots/<set>/<locale>/<nn>-<screen>.<ext>
 */
export class StoreKitFiles {
  /** One write at a time per app: two changes never lose each other. */
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(readonly root: string) {}

  private dir(projectId: string): string {
    if (!/^prj_[A-Za-z0-9]+$/.test(projectId)) throw new Error("Invalid project ID.");
    return within(this.root, projectId);
  }

  async read(projectId: string): Promise<StoreKit> {
    const file = path.join(this.dir(projectId), "kit.json");
    const text = await fs.readFile(file, "utf8").catch(() => null);
    return readStoreKit(text);
  }

  /** Whether the app has a kit at all. */
  async exists(projectId: string): Promise<boolean> {
    return fs
      .stat(path.join(this.dir(projectId), "kit.json"))
      .then(() => true)
      .catch(() => false);
  }

  /** Reads, changes and writes the kit, one change at a time per app. */
  async update(
    projectId: string,
    change: (kit: StoreKit) => StoreKit | Promise<StoreKit>,
  ): Promise<StoreKit> {
    const previous = this.locks.get(projectId) ?? Promise.resolve();
    const work = previous
      .catch(() => undefined)
      .then(async () => {
        const next = await change(await this.read(projectId));
        await this.writeAtomic(
          path.join(this.dir(projectId), "kit.json"),
          Buffer.from(JSON.stringify(next, null, 2)),
        );
        return next;
      });
    this.locks.set(projectId, work);
    try {
      return await work;
    } finally {
      if (this.locks.get(projectId) === work) this.locks.delete(projectId);
    }
  }

  /** Saves one drawn image and says what the kit records about it. */
  async saveShot(
    projectId: string,
    set: string,
    locale: string,
    index: number,
    screenId: string,
    image: { bytes: Buffer; width: number; height: number; ext: "png" | "jpg" },
  ): Promise<StoreShot> {
    const name = `${String(index + 1).padStart(2, "0")}-${screenId}.${image.ext}`;
    const file = this.shotPath(projectId, set, locale, name);
    await this.writeAtomic(file, image.bytes);
    return {
      file: name,
      screenId,
      width: image.width,
      height: image.height,
      bytes: image.bytes.length,
      sha256: createHash("sha256").update(image.bytes).digest("hex"),
    };
  }

  async readShot(projectId: string, set: string, locale: string, file: string): Promise<Buffer> {
    return fs.readFile(this.shotPath(projectId, set, locale, file));
  }

  /**
   * Removes a set's drawn images in one locale before it is drawn again. The ones a person added
   * (`NN-own-…`) stay.
   */
  async clearShots(projectId: string, set: string, locale: string): Promise<void> {
    const dir = this.shotDir(projectId, set, locale);
    const files = await fs.readdir(dir).catch(() => [] as string[]);
    for (const file of files) {
      if (!OWN_FILE.test(file)) await fs.rm(path.join(dir, file), { force: true });
    }
  }

  /** Removes one image. */
  async removeShot(projectId: string, set: string, locale: string, file: string): Promise<void> {
    await fs.rm(this.shotPath(projectId, set, locale, file), { force: true });
  }

  async remove(projectId: string): Promise<void> {
    await fs.rm(this.dir(projectId), { recursive: true, force: true });
  }

  private shotDir(projectId: string, set: string, locale: string): string {
    if (!/^[a-z0-9.-]{1,40}$/.test(set)) throw new Error("Invalid screenshot set.");
    if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(locale)) throw new Error("Invalid locale.");
    return within(this.dir(projectId), path.join("shots", set, locale));
  }

  private shotPath(projectId: string, set: string, locale: string, file: string): string {
    if (!/^\d{2}-[a-z0-9-]{1,40}\.(png|jpg)$/.test(file))
      throw new Error("Invalid screenshot name.");
    return within(this.shotDir(projectId, set, locale), file);
  }

  private async writeAtomic(file: string, bytes: Buffer): Promise<void> {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, bytes, { mode: 0o600, flag: "wx" });
      await fs.rename(temp, file);
    } finally {
      await fs.rm(temp, { force: true });
    }
  }
}
