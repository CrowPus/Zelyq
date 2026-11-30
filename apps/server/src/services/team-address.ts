import { RESERVED_TEAM_ADDRESSES, slugify } from "@zelyq/core";
import type { Store } from "@zelyq/db";

/**
 * A team's address: zelyq.example/<slug>. Lower-case letters, digits and dashes; not one of
 * Zelyq's own top-level pages; not another team's, now or before a rename (an old address keeps
 * opening its team).
 */

const RESERVED = new Set(RESERVED_TEAM_ADDRESSES);

const SHAPE = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

export type AddressProblem = "shape" | "reserved" | "taken";

export const ADDRESS_WORDS: Record<AddressProblem, string> = {
  shape:
    "An address is 2 to 48 lower-case letters, digits and dashes, and starts and ends with a letter or digit.",
  reserved: "That address is one of Zelyq's own. Choose another.",
  taken: "Another team has that address. Choose another.",
};

/** What is wrong with this address for this team (none: it may have it). */
export async function addressProblem(
  store: Store,
  slug: string,
  teamId?: string,
): Promise<AddressProblem | null> {
  if (slug.length < 2 || !SHAPE.test(slug) || slug.includes("--")) return "shape";
  if (RESERVED.has(slug)) return "reserved";
  const owner = await store.teams.findBySlug(slug);
  if (owner && owner.id !== teamId) return "taken";
  const before = await store.teams.findByOldSlug(slug);
  if (before && before.id !== teamId) return "taken";
  return null;
}

/** A free address made from a name: "Rovax Technologies" → rovax-technologies, then -2, -3… */
export async function freeAddress(store: Store, name: string): Promise<string> {
  let base = slugify(name, "team").slice(0, 44).replace(/-+$/, "");
  if (base.length < 2) base = `${base || "team"}-team`.slice(0, 44);
  let slug = base;
  for (let attempt = 2; await addressProblem(store, slug); attempt++) {
    slug = `${base}-${attempt}`;
  }
  return slug;
}
