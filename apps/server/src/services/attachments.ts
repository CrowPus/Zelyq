import fs from "node:fs/promises";
import path from "node:path";
import type { AttachmentRef } from "@zelyq/core";
import { newId, ZelyqError } from "@zelyq/core";

const MAX_BYTES = 8 * 1024 * 1024;
/** Screenshots the agent took, told apart from what people attached by their name. */
const SHOT_PREFIX = "agent-screenshot-";
/** About 40 × 100 KB: a few turns of checks, bounded whatever the agent does. */
const SHOTS_KEPT = 40;
/** Served inline on the app's address: only types a browser shows as a picture. */
const SHOT_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

interface StoredMeta {
  filename: string;
  mimeType: string;
  sizeBytes: number;
}

/**
 * Where a prompt's uploaded files live. Deliberately not the project's own
 * workspace: an attachment is conversation data, not project data, and a
 * project's files are committed to git automatically — an image landing in
 * that history by accident is not this feature's call to make.
 *
 * Uses plain `node:fs` directly, the same way `secrets.ts` already does for
 * the encryption key file — this is application data outside `RuntimeDriver`'s
 * scope, not a project file, so it has no business going through the
 * abstraction meant for those.
 *
 * Metadata is a small sidecar JSON file next to the bytes rather than a new
 * database table: an attachment's own reference (id, filename, mimeType,
 * sizeBytes) already lives on the message row that used it, which is the
 * only place that ever needs to list them; this only ever needs to answer
 * "what are the bytes and type for this one id", which a sidecar answers
 * without a schema migration.
 */
export class AttachmentService {
  /** Wraps work on an app's attachments: a sleeping app wakes first, and it counts as in use (storage/app-sleep.ts). */
  guard: <T>(projectId: string, work: () => Promise<T>) => Promise<T> = (_projectId, work) =>
    work();

  constructor(private readonly baseDir: string) {}

  private dirFor(projectId: string): string {
    // The id has already gone through `newId`/route validation by the time
    // it reaches here — never user-supplied text used as a path segment.
    return path.join(this.baseDir, projectId);
  }

  private blobPath(projectId: string, id: string): string {
    return path.join(this.dirFor(projectId), id);
  }

  private metaPath(projectId: string, id: string): string {
    return path.join(this.dirFor(projectId), `${id}.json`);
  }

  async store(
    projectId: string,
    input: { filename: string; mimeType: string; data: string },
  ): Promise<AttachmentRef> {
    return await this.guard(projectId, () => this.storeNow(projectId, input));
  }

  private async storeNow(
    projectId: string,
    input: { filename: string; mimeType: string; data: string },
  ): Promise<AttachmentRef> {
    let bytes: Buffer;
    try {
      bytes = Buffer.from(input.data, "base64");
    } catch {
      throw ZelyqError.badRequest("That attachment's data was not valid base64.");
    }
    if (bytes.length === 0) {
      throw ZelyqError.badRequest("That attachment is empty.");
    }
    if (bytes.length > MAX_BYTES) {
      throw ZelyqError.badRequest(
        `That attachment is ${Math.ceil(bytes.length / 1024 / 1024)}MB — the limit is ` +
          `${MAX_BYTES / 1024 / 1024}MB.`,
      );
    }

    const id = newId("attachment");
    const meta: StoredMeta = {
      filename: input.filename,
      mimeType: input.mimeType || "application/octet-stream",
      sizeBytes: bytes.length,
    };

    await fs.mkdir(this.dirFor(projectId), { recursive: true });
    await fs.writeFile(this.blobPath(projectId, id), bytes);
    await fs.writeFile(this.metaPath(projectId, id), JSON.stringify(meta));

    return { id, ...meta };
  }

  /** Null for an id that was never stored, or belongs to a different project. */
  async get(projectId: string, id: string): Promise<{ ref: AttachmentRef; data: Buffer } | null> {
    return await this.guard(projectId, () => this.getNow(projectId, id));
  }

  private async getNow(
    projectId: string,
    id: string,
  ): Promise<{ ref: AttachmentRef; data: Buffer } | null> {
    try {
      const [data, metaRaw] = await Promise.all([
        fs.readFile(this.blobPath(projectId, id)),
        fs.readFile(this.metaPath(projectId, id), "utf8"),
      ]);
      const meta = JSON.parse(metaRaw) as StoredMeta;
      return { ref: { id, ...meta }, data };
    } catch {
      return null;
    }
  }

  /**
   * A picture the agent took for the person (a screenshot shown in the chat). Only image types,
   * and only the newest few per app are kept: they come by themselves, many a turn, and nobody
   * asked to store them, so they must not fill the team's storage. Older ones are removed; the
   * chat shows a missing one as gone, not broken.
   */
  async storeShot(
    projectId: string,
    input: { width: number; height: number; mimeType: string; data: string },
  ): Promise<AttachmentRef | null> {
    if (!SHOT_TYPES.has(input.mimeType)) return null;
    return await this.guard(projectId, async () => {
      const ref = await this.storeNow(projectId, {
        filename: `${SHOT_PREFIX}${input.width}x${input.height}.${input.mimeType.split("/")[1]}`,
        mimeType: input.mimeType,
        data: input.data,
      });
      await this.pruneShots(projectId).catch(() => undefined);
      return ref;
    });
  }

  /** Keeps the newest `SHOTS_KEPT` screenshots of an app. */
  private async pruneShots(projectId: string): Promise<void> {
    const dir = this.dirFor(projectId);
    const shots: Array<{ id: string; at: number }> = [];
    for (const name of await fs.readdir(dir)) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -".json".length);
      try {
        const meta = JSON.parse(await fs.readFile(path.join(dir, name), "utf8")) as StoredMeta;
        if (!meta.filename.startsWith(SHOT_PREFIX)) continue;
        shots.push({ id, at: (await fs.stat(path.join(dir, name))).mtimeMs });
      } catch {
        // Not readable: not ours to judge.
      }
    }
    shots.sort((a, b) => b.at - a.at);
    for (const old of shots.slice(SHOTS_KEPT)) {
      await fs.rm(this.blobPath(projectId, old.id), { force: true });
      await fs.rm(this.metaPath(projectId, old.id), { force: true });
    }
  }

  async removeProject(projectId: string): Promise<void> {
    await this.guard(projectId, () =>
      fs.rm(this.dirFor(projectId), { recursive: true, force: true }),
    );
  }
}
