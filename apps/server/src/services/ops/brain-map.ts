import type { OpsAccessItem, OpsJobSummary, OpsStatusView } from "@zelyq/core";

/**
 * Ops' brain as one web: what it knows (notes, wishes, lessons and the guards made from them),
 * what it looks after (apps, environments, machines, pipelines, connected services) and the
 * conversations it had, linked by what each is about. Built from what the team can already
 * see; nothing here is new data and nothing secret is in it (secrets appear by name at most).
 */

export type BrainNodeKind =
  | "ops"
  | "team"
  | "app"
  | "environment"
  | "machine"
  | "pipeline"
  | "service"
  | "note"
  | "wish"
  | "lesson"
  | "guard"
  | "conversation";

export interface BrainNode {
  id: string;
  kind: BrainNodeKind;
  name: string;
  /** What the side panel shows when it is clicked. */
  detail: string | null;
  /** When it was made or last changed. */
  at: string | null;
  /** active / retired / a conversation's stage / a light (green, red…). */
  state: string | null;
}

export interface BrainLink {
  source: string;
  target: string;
  /** about: memory about a thing; runs-on: an app in an environment; named: a conversation named it. */
  kind: "about" | "has" | "runs-on" | "named" | "from";
}

export interface BrainMap {
  nodes: BrainNode[];
  links: BrainLink[];
  counts: Partial<Record<BrainNodeKind, number>>;
}

export interface MemoryParts {
  sheets: { id: string; subject: string; body: string; version: number; updatedAt: string }[];
  wishes: { id: string; text: string; scope: string; active: boolean; createdAt: string }[];
  lessons: {
    id: string;
    what: string;
    why: string;
    rule: string;
    scope: string;
    status: string;
    createdAt: string;
  }[];
  guards: {
    id: string;
    kind: string;
    words: string;
    scope: string;
    lessonId: string | null;
    active: boolean;
  }[];
}

const SUBJECT_KINDS = new Set(["app", "environment", "machine", "pipeline", "service"]);

const short = (text: string, max = 80) =>
  text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;

export function buildBrainMap(input: {
  memory: MemoryParts;
  access: OpsAccessItem[];
  status: Pick<OpsStatusView, "apps"> | null;
  jobs: OpsJobSummary[];
}): BrainMap {
  const nodes = new Map<string, BrainNode>();
  const links: BrainLink[] = [];
  const seen = new Set<string>();
  const add = (node: BrainNode) => {
    if (!nodes.has(node.id)) nodes.set(node.id, node);
    return node.id;
  };
  const link = (source: string, target: string, kind: BrainLink["kind"]) => {
    if (source === target) return;
    const key = `${source}>${target}`;
    if (seen.has(key) || seen.has(`${target}>${source}`)) return;
    seen.add(key);
    links.push({ source, target, kind });
  };

  add({ id: "ops", kind: "ops", name: "Ops", detail: null, at: null, state: null });
  add({ id: "team", kind: "team", name: "The team", detail: null, at: null, state: null });
  link("ops", "team", "has");

  /** "app:shop" → the shop's node (made when first named), joined to the team. */
  const subject = (scope: string): string => {
    if (!scope || scope === "team") return "team";
    const [kind, ...rest] = scope.split(":");
    const name = rest.join(":");
    if (!kind || !name || !SUBJECT_KINDS.has(kind)) return "team";
    // "app:shop" and the app named "Shop" are one thing.
    const id = `${kind}:${name.toLowerCase()}`;
    if (!nodes.has(id)) {
      add({ id, kind: kind as BrainNodeKind, name, detail: null, at: null, state: null });
      link(id, "team", "has");
    }
    return id;
  };

  // What Ops looks after (what it was given, and what it sees live).
  for (const item of input.access) {
    // An app is a "project" to the access list; the Vault's secrets are left out.
    const kind = item.kind === "project" ? "app" : item.kind;
    if (!SUBJECT_KINDS.has(kind)) continue;
    const id = subject(`${kind}:${item.name}`);
    const node = nodes.get(id);
    if (node) node.name = item.name;
    if (node && !node.detail) {
      node.detail = [item.detail, item.level ? `Ops: ${item.level}` : "Ops: no access"]
        .filter(Boolean)
        .join(" · ");
    }
  }
  for (const app of input.status?.apps ?? []) {
    const appId = subject(`app:${app.app}`);
    const envId = subject(`environment:${app.environment}`);
    const node = nodes.get(appId);
    if (node) {
      node.state = app.light;
      node.detail = node.detail ?? (app.url ? `Live at ${app.url}` : null);
    }
    link(appId, envId, "runs-on");
  }

  // What it knows.
  for (const sheet of input.memory.sheets) {
    const id = add({
      id: `note:${sheet.id}`,
      kind: "note",
      name: short(`Notes on ${sheet.subject.replace(/^[a-z]+:/, "")}`),
      detail: sheet.body.slice(0, 4000),
      at: sheet.updatedAt,
      state: `v${sheet.version}`,
    });
    link(id, subject(sheet.subject), "about");
  }
  for (const wish of input.memory.wishes) {
    const id = add({
      id: `wish:${wish.id}`,
      kind: "wish",
      name: short(wish.text),
      detail: wish.text,
      at: wish.createdAt,
      state: wish.active ? "active" : "off",
    });
    link(id, subject(wish.scope), "about");
  }
  for (const lesson of input.memory.lessons) {
    const id = add({
      id: `lesson:${lesson.id}`,
      kind: "lesson",
      name: short(lesson.rule),
      detail: `${lesson.what}\n\nWhy: ${lesson.why}\n\nRule: ${lesson.rule}`,
      at: lesson.createdAt,
      state: lesson.status,
    });
    link(id, subject(lesson.scope), "about");
  }
  for (const guard of input.memory.guards) {
    const id = add({
      id: `guard:${guard.id}`,
      kind: "guard",
      name: short(guard.words),
      detail: guard.words,
      at: null,
      state: guard.active ? "active" : "off",
    });
    if (guard.lessonId && nodes.has(`lesson:${guard.lessonId}`))
      link(id, `lesson:${guard.lessonId}`, "from");
    else link(id, subject(guard.scope), "about");
  }

  // What it did: each conversation joined to the things it names (else to the team).
  const named = [...nodes.values()].filter((node) => SUBJECT_KINDS.has(node.kind));
  for (const job of input.jobs) {
    const id = add({
      id: `conversation:${job.id}`,
      kind: "conversation",
      name: short(job.request),
      detail: [job.request, job.outcome].filter(Boolean).join("\n\n"),
      at: job.createdAt,
      state: job.stage,
    });
    const text = `${job.request} ${job.outcome ?? ""}`.toLowerCase();
    const about = named.filter(
      (node) => node.name.length >= 3 && text.includes(node.name.toLowerCase()),
    );
    if (about.length === 0) link(id, "team", "named");
    for (const node of about.slice(0, 6)) link(id, node.id, "named");
  }

  const counts: Partial<Record<BrainNodeKind, number>> = {};
  for (const node of nodes.values()) counts[node.kind] = (counts[node.kind] ?? 0) + 1;
  return { nodes: [...nodes.values()], links, counts };
}
