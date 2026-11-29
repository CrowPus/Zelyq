import { useMutation, useQuery } from "@tanstack/react-query";
import {
  Crosshair,
  Expand,
  Maximize2,
  Minus,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Send,
  Tag,
  X,
} from "lucide-react";
import { type ReactNode, useCallback, useMemo, useRef, useState } from "react";
import ForceGraph2D, {
  type ForceGraphMethods,
  type LinkObject,
  type NodeObject,
} from "react-force-graph-2d";
import { useOpsJob } from "../../hooks/useOpsJob";
import { api, type BrainMapView, type BrainNodeKind, type BrainNodeView } from "../../lib/api";
import { BRAIN, BRAIN_KIND_COLOR } from "../../lib/brain-palette";
import { t } from "../../lib/i18n";
import { formatRelative } from "../../lib/vault";
import { Button, Pressable, SearchField, Spinner, Textarea } from "../ui";
import { scopeName, TeachOps } from "./TeachOps";

/**
 * Ops' brain: everything it knows, looks after and did, drawn as one web (like Control
 * Tower's Brain). Hover a node to trace its threads, click it to read it; the box below asks
 * Ops about it. Built from what the team can already see.
 */

type Node = NodeObject<BrainNodeView & { degree: number }>;
type Edge = LinkObject<Node, { kind: string }>;

const KINDS: Record<BrainNodeKind, { label: string; color: string }> = {
  ops: { label: t("Ops"), color: BRAIN_KIND_COLOR.ops },
  team: { label: t("Team"), color: BRAIN_KIND_COLOR.team },
  app: { label: t("Apps"), color: BRAIN_KIND_COLOR.app },
  environment: { label: t("Environments"), color: BRAIN_KIND_COLOR.environment },
  machine: { label: t("Machines"), color: BRAIN_KIND_COLOR.machine },
  pipeline: { label: t("Pipelines"), color: BRAIN_KIND_COLOR.pipeline },
  service: { label: t("Services"), color: BRAIN_KIND_COLOR.service },
  note: { label: t("Notes"), color: BRAIN_KIND_COLOR.note },
  wish: { label: t("Wishes"), color: BRAIN_KIND_COLOR.wish },
  lesson: { label: t("Lessons"), color: BRAIN_KIND_COLOR.lesson },
  guard: { label: t("Guards"), color: BRAIN_KIND_COLOR.guard },
  conversation: { label: t("Conversations"), color: BRAIN_KIND_COLOR.conversation },
};
const ORDER = Object.keys(KINDS) as BrainNodeKind[];
const TEACHABLE = new Set<BrainNodeKind>(["app", "environment", "machine"]);
const BIG = new Set<BrainNodeKind>([
  "ops",
  "team",
  "app",
  "environment",
  "machine",
  "pipeline",
  "service",
]);
const LIGHT = BRAIN.light;

const idOf = (end: unknown) =>
  typeof end === "object" && end !== null ? String((end as { id?: unknown }).id) : String(end);

function radius(n: Node): number {
  if (n.kind === "ops") return 11;
  if (n.kind === "team") return 8;
  if (BIG.has(n.kind)) return 5.5 + Math.min(Math.sqrt(n.degree), 5);
  return 2.8 + Math.min(Math.sqrt(n.degree), 4) * 0.6;
}

export function OpsBrain({
  teamId,
  onAsked,
  canEdit,
}: {
  teamId: string;
  onAsked: () => void;
  /** Editors and admins teach Ops and ask it. */
  canEdit: boolean;
}) {
  const brain = useQuery({
    queryKey: ["ops-brain", teamId],
    queryFn: () => api.ops.brain(teamId),
    refetchInterval: 60_000,
  });
  const data = brain.data;
  const [hidden, setHidden] = useState<Set<BrainNodeKind>>(new Set());
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const [labels, setLabels] = useState(true);
  const [frozen, setFrozen] = useState(false);
  const graphRef = useRef<ForceGraphMethods<Node, Edge> | undefined>(undefined);
  const [size, setSize] = useState({ width: 600, height: 480 });
  const fitted = useRef(false);
  /** Every node drawn so far, by id: its place on the map carries over to the next data. */
  const placed = useRef(new Map<string, Node>());

  // Watches the map's box from the moment it appears (it is not there while loading).
  const watching = useRef<ResizeObserver | null>(null);
  const box = useCallback((element: HTMLDivElement | null) => {
    watching.current?.disconnect();
    watching.current = null;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(element);
    watching.current = observer;
  }, []);

  // Neighbours of every node, and the graph as the canvas wants it (kept between refreshes).
  const { byId, neighbours, graphData } = useMemo(() => {
    const neighbours = new Map<string, Set<string>>();
    const links = data?.links ?? [];
    for (const link of links) {
      if (!neighbours.has(link.source)) neighbours.set(link.source, new Set());
      if (!neighbours.has(link.target)) neighbours.set(link.target, new Set());
      neighbours.get(link.source)?.add(link.target);
      neighbours.get(link.target)?.add(link.source);
    }
    const around = focus ? new Set([focus, ...(neighbours.get(focus) ?? [])]) : null;
    if (around && focus) {
      // "Around" keeps the node and everything two steps from it, not through the hubs
      // (nearly everything joins the team, so through it would be the whole map).
      for (const id of [...around]) {
        if (id === "team" || id === "ops") continue;
        for (const next of neighbours.get(id) ?? []) around.add(next);
      }
    }
    const visible = (data?.nodes ?? []).filter(
      (node) => !hidden.has(node.kind) && (!around || around.has(node.id)),
    );
    const keep = new Set(visible.map((node) => node.id));
    // Where each node already is stays where it is (a refresh or a filter does not re-lay the map).
    const before = placed.current;
    const byId = new Map<string, Node>();
    for (const node of visible) {
      const was = before.get(node.id);
      byId.set(node.id, {
        ...node,
        degree: neighbours.get(node.id)?.size ?? 0,
        ...(was ? { x: was.x, y: was.y, vx: was.vx, vy: was.vy, fx: was.fx, fy: was.fy } : {}),
      });
    }
    for (const [id, node] of byId) before.set(id, node);
    return {
      byId,
      neighbours,
      graphData: {
        nodes: [...byId.values()],
        links: links
          .filter((link) => keep.has(link.source) && keep.has(link.target))
          .map((link) => ({ ...link })) as Edge[],
      },
    };
  }, [data, hidden, focus]);

  const active = useMemo(() => {
    const at = hovered ?? selected;
    if (!at) return null;
    return new Set([at, ...(neighbours.get(at) ?? [])]);
  }, [hovered, selected, neighbours]);
  const lit = (link: Edge) =>
    Boolean(active?.has(idOf(link.source)) && active?.has(idOf(link.target)));

  const drawNode = useCallback(
    (n: Node, ctx: CanvasRenderingContext2D, scale: number) => {
      const x = n.x ?? 0;
      const y = n.y ?? 0;
      const r = radius(n);
      const dim = active !== null && !active.has(n.id);
      const color = KINDS[n.kind]?.color ?? BRAIN.muted;
      ctx.globalAlpha = dim ? 0.12 : 1;
      const working =
        n.kind === "conversation" && n.state && !["done", "failed", "stopped"].includes(n.state);
      if ((n.kind === "ops" || working) && !dim) {
        ctx.shadowColor = color;
        ctx.shadowBlur = 18;
      }
      ctx.beginPath();
      ctx.arc(x, y, r, 0, 2 * Math.PI);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.shadowBlur = 0;
      // An app's light, as a ring.
      if (n.kind === "app" && n.state && LIGHT[n.state]) {
        ctx.lineWidth = 2 / scale + 0.6;
        ctx.strokeStyle = LIGHT[n.state] as string;
        ctx.stroke();
      }
      // Off or retired: hollow.
      if (n.state === "retired" || n.state === "off") {
        ctx.beginPath();
        ctx.arc(x, y, r * 0.55, 0, 2 * Math.PI);
        ctx.fillStyle = BRAIN.field;
        ctx.fill();
      }
      if (n.id === selected) {
        ctx.beginPath();
        ctx.arc(x, y, r + 3 / scale + 1.5, 0, 2 * Math.PI);
        ctx.lineWidth = 2 / scale;
        ctx.strokeStyle = BRAIN.selected;
        ctx.stroke();
      }
      const big = BIG.has(n.kind);
      const named =
        (active?.has(n.id) && (active.size < 50 || big || scale > 1.6)) || n.id === selected;
      if (labels && (big || named || scale > 2.6)) {
        const fontSize = (big ? 12 : 10.5) / scale;
        ctx.font = `${big ? 600 : 500} ${fontSize}px Inter, system-ui, sans-serif`;
        const text = n.name.length > 42 ? `${n.name.slice(0, 40)}…` : n.name;
        const width = ctx.measureText(text).width;
        const pad = 3 / scale;
        const top = y + r + 3 / scale;
        ctx.fillStyle = "rgba(11,17,32,0.78)";
        ctx.fillRect(x - width / 2 - pad, top, width + pad * 2, fontSize + pad * 2);
        ctx.fillStyle = BRAIN.text;
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        ctx.fillText(text, x, top + pad);
      }
      ctx.globalAlpha = 1;
    },
    [active, selected, labels],
  );

  const select = (id: string) => {
    setSelected(id);
    const node = byId.get(id);
    if (node?.x !== undefined && node.y !== undefined) {
      graphRef.current?.centerAt(node.x, node.y, 500);
      graphRef.current?.zoom(Math.max(graphRef.current.zoom(), 2.2), 500);
    }
  };

  const words = query.trim().toLowerCase();
  const listed = [...byId.values()]
    .filter((node) => !words || node.name.toLowerCase().includes(words))
    .sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || b.degree - a.degree)
    .slice(0, 300);
  const node = selected ? (byId.get(selected) ?? null) : null;
  // What a person can teach Ops about: the team, or one app, environment or machine.
  const targets = (data?.nodes ?? [])
    .filter((item) => TEACHABLE.has(item.kind))
    .map((item) => ({
      scope: `${item.kind}:${scopeName(item.name)}`,
      label: `${KINDS[item.kind].label}: ${item.name}`,
    }));

  if (brain.isLoading) return <Spinner />;
  if (brain.isError)
    return (
      <p className="text-sm text-danger">
        {t("The map could not be loaded: {reason}", { reason: (brain.error as Error).message })}
      </p>
    );
  return (
    <div className="grid gap-3">
      <div className="grid min-h-[560px] overflow-hidden rounded-lg border border-border-default lg:h-[calc(100dvh-17rem)] lg:grid-cols-[260px_minmax(0,1fr)_300px]">
        {/* Find and filter */}
        <aside className="flex min-h-0 flex-col gap-2 border-b border-border-default bg-surface p-3 lg:border-r lg:border-b-0">
          <SearchField
            value={query}
            onValueChange={setQuery}
            placeholder={t("Find in the brain")}
            aria-label={t("Find in the brain")}
          />
          <div className="flex flex-wrap gap-1">
            {ORDER.filter((kind) => (data?.counts[kind] ?? 0) > 0).map((kind) => {
              const off = hidden.has(kind);
              return (
                <Pressable
                  key={kind}
                  type="button"
                  aria-pressed={!off}
                  onClick={() => {
                    const next = new Set(hidden);
                    if (off) next.delete(kind);
                    else next.add(kind);
                    setHidden(next);
                  }}
                  className={`inline-flex items-center gap-1 rounded-full border border-border-default px-2 py-0.5 text-2xs ${off ? "text-fg-muted line-through" : "text-fg-secondary"}`}
                >
                  <span className="size-2 rounded-full" style={{ background: KINDS[kind].color }} />
                  {KINDS[kind].label} {data?.counts[kind]}
                </Pressable>
              );
            })}
          </div>
          <ul className="min-h-0 flex-1 overflow-y-auto">
            {listed.map((item) => (
              <li key={item.id}>
                <Pressable
                  type="button"
                  onClick={() => select(item.id)}
                  onMouseEnter={() => setHovered(item.id)}
                  onMouseLeave={() => setHovered(null)}
                  className={`flex w-full items-center gap-2 rounded px-1.5 py-1 text-left text-xs hover:bg-surface-hover ${item.id === selected ? "bg-surface-hover" : ""}`}
                >
                  <span
                    className="size-2 shrink-0 rounded-full"
                    style={{ background: KINDS[item.kind].color }}
                  />
                  <span className="min-w-0 flex-1 truncate text-fg">{item.name}</span>
                  <span className="shrink-0 text-2xs text-fg-muted">{KINDS[item.kind].label}</span>
                </Pressable>
              </li>
            ))}
          </ul>
        </aside>

        {/* The web */}
        <section
          className="relative min-h-[420px]"
          style={{ background: BRAIN.field }}
          aria-label={t("Ops’ brain")}
        >
          <div ref={box} className="absolute inset-0">
            {data && (
              <ForceGraph2D<Node, Edge>
                ref={graphRef}
                width={size.width}
                height={size.height}
                graphData={graphData}
                backgroundColor="rgba(0,0,0,0)"
                nodeId="id"
                nodeLabel={(n) => `${KINDS[n.kind]?.label ?? n.kind}: ${n.name}`}
                nodeCanvasObject={drawNode}
                nodePointerAreaPaint={(n, paint, ctx) => {
                  ctx.fillStyle = paint;
                  ctx.beginPath();
                  ctx.arc(n.x ?? 0, n.y ?? 0, radius(n) + 2, 0, 2 * Math.PI);
                  ctx.fill();
                }}
                linkColor={(l) =>
                  lit(l)
                    ? `${KINDS[byId.get(idOf(l.source))?.kind ?? "team"]?.color ?? BRAIN.muted}cc`
                    : active
                      ? "rgba(148,163,184,0.05)"
                      : "rgba(148,163,184,0.18)"
                }
                linkWidth={(l) => (lit(l) ? 1.6 : 0.5)}
                linkDirectionalParticles={(l) => (lit(l) ? 2 : 0)}
                linkDirectionalParticleWidth={2.2}
                linkDirectionalParticleSpeed={0.006}
                onNodeHover={(n) => setHovered(n ? String(n.id) : null)}
                onNodeClick={(n) => select(String(n.id))}
                onBackgroundClick={() => setSelected(null)}
                onNodeDragEnd={(n) => {
                  n.fx = n.x;
                  n.fy = n.y;
                }}
                cooldownTicks={frozen ? 0 : 300}
                onEngineStop={() => {
                  if (!fitted.current) {
                    fitted.current = true;
                    graphRef.current?.zoomToFit(500, 40);
                  }
                }}
                d3VelocityDecay={0.3}
                warmupTicks={40}
                minZoom={0.2}
                maxZoom={12}
              />
            )}
          </div>
          <div
            className="absolute top-3 left-3 flex flex-wrap gap-1 rounded-md border border-white/10 p-1 backdrop-blur"
            style={{ background: `${BRAIN.field}cc` }}
          >
            <Tool
              label={t("Zoom in")}
              onClick={() => graphRef.current?.zoom(graphRef.current.zoom() * 1.4, 300)}
            >
              <Plus size={14} />
            </Tool>
            <Tool
              label={t("Zoom out")}
              onClick={() => graphRef.current?.zoom(graphRef.current.zoom() / 1.4, 300)}
            >
              <Minus size={14} />
            </Tool>
            <Tool label={t("Fit everything")} onClick={() => graphRef.current?.zoomToFit(600, 40)}>
              <Maximize2 size={14} />
            </Tool>
            <Tool
              label={labels ? t("Hide names") : t("Show names")}
              pressed={labels}
              onClick={() => setLabels(!labels)}
            >
              <Tag size={14} />
            </Tool>
            <Tool
              label={frozen ? t("Let the map move") : t("Hold the map still")}
              pressed={frozen}
              onClick={() => {
                setFrozen(!frozen);
                if (frozen) graphRef.current?.d3ReheatSimulation();
              }}
            >
              {frozen ? <Play size={14} /> : <Pause size={14} />}
            </Tool>
            <Tool
              label={t("Shake up the layout")}
              onClick={() => {
                for (const item of byId.values()) {
                  item.fx = undefined;
                  item.fy = undefined;
                }
                graphRef.current?.d3ReheatSimulation();
              }}
            >
              <Expand size={14} />
            </Tool>
            <Tool label={t("Refresh now")} onClick={() => void brain.refetch()}>
              <RefreshCw size={14} />
            </Tool>
          </div>
          {focus && (
            <Pressable
              type="button"
              onClick={() => setFocus(null)}
              className="absolute top-3 right-3 flex items-center gap-1.5 rounded-full border border-white/10 px-3 py-1 text-xs backdrop-blur"
              style={{ background: `${BRAIN.field}e6`, color: BRAIN.text }}
            >
              <Crosshair size={13} style={{ color: BRAIN_KIND_COLOR.ops }} />
              {t("Around {name}", { name: (byId.get(focus)?.name ?? "").slice(0, 30) })}
              <X size={13} />
            </Pressable>
          )}
          <div
            className="pointer-events-none absolute bottom-3 left-3 flex flex-wrap gap-3 text-2xs"
            style={{ color: BRAIN.muted }}
          >
            <span className="flex items-center gap-1">
              <span
                className="size-2 rounded-full ring-2"
                style={{ ["--tw-ring-color" as string]: BRAIN.light.green }}
              />{" "}
              {t("app up")}
            </span>
            <span className="flex items-center gap-1">
              <span
                className="size-2 rounded-full ring-2"
                style={{ ["--tw-ring-color" as string]: BRAIN.light.red }}
              />{" "}
              {t("app down")}
            </span>
            <span className="flex items-center gap-1">
              <span className="size-2 rounded-full border" style={{ borderColor: BRAIN.muted }} />{" "}
              {t("retired or off")}
            </span>
          </div>
        </section>

        {/* Read it */}
        <aside className="min-h-0 overflow-y-auto border-t border-border-default bg-surface p-4 lg:border-t-0 lg:border-l">
          {node ? (
            <Details
              node={node}
              around={[...(neighbours.get(node.id) ?? [])]
                .map((id) => byId.get(id))
                .filter((one): one is Node => Boolean(one))}
              focused={focus === node.id}
              onFocus={() => setFocus(focus === node.id ? null : node.id)}
              onPick={select}
              onClose={() => setSelected(null)}
            />
          ) : (
            <Overview data={data ?? null} />
          )}
        </aside>
      </div>
      {canEdit && (
        <div className="grid gap-3 lg:grid-cols-2">
          <TeachOps
            teamId={teamId}
            compact
            targets={targets}
            preferred={
              node && TEACHABLE.has(node.kind) ? `${node.kind}:${scopeName(node.name)}` : null
            }
          />
          <Ask teamId={teamId} about={node} onAsked={onAsked} />
        </div>
      )}
    </div>
  );
}

function Tool({
  label,
  onClick,
  pressed,
  children,
}: {
  label: string;
  onClick: () => void;
  pressed?: boolean;
  children: ReactNode;
}) {
  return (
    <Pressable
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      onClick={onClick}
      className={`grid size-7 place-items-center rounded hover:bg-white/10 ${pressed ? "bg-white/10" : ""}`}
      style={{ color: BRAIN.tool }}
    >
      {children}
    </Pressable>
  );
}

function Overview({ data }: { data: BrainMapView | null }) {
  return (
    <div className="grid gap-3">
      <div>
        <h3 className="text-sm font-medium text-fg">{t("What Ops knows")}</h3>
        <p className="mt-1 text-xs text-fg-secondary">
          {t(
            "Everything Ops knows, looks after and did, drawn as one web: its notes, your wishes and the lessons it learned sit beside the apps, environments and machines they are about; each conversation links to what it named. Hover a node to trace its threads; click it to read it.",
          )}
        </p>
      </div>
      <div className="grid grid-cols-2 gap-2">
        {ORDER.filter(
          (kind) => kind !== "ops" && kind !== "team" && (data?.counts[kind] ?? 0) > 0,
        ).map((kind) => (
          <div key={kind} className="rounded-md border border-border-default px-2.5 py-2">
            <p className="flex items-center gap-1.5 text-2xs text-fg-muted">
              <span className="size-2 rounded-full" style={{ background: KINDS[kind].color }} />
              {KINDS[kind].label}
            </p>
            <p className="mt-0.5 text-lg font-semibold text-fg tabular-nums">
              {data?.counts[kind]}
            </p>
          </div>
        ))}
      </div>
      <p className="text-2xs text-fg-muted">
        {t("Drag a node to pin it; “Shake up the layout” lets every node go again.")}
      </p>
    </div>
  );
}

function Details({
  node,
  around,
  focused,
  onFocus,
  onPick,
  onClose,
}: {
  node: Node;
  around: Node[];
  focused: boolean;
  onFocus: () => void;
  onPick: (id: string) => void;
  onClose: () => void;
}) {
  return (
    <div className="grid gap-3">
      <div className="flex items-start gap-2">
        <span
          className="mt-1 size-2.5 shrink-0 rounded-full"
          style={{ background: KINDS[node.kind].color }}
        />
        <div className="min-w-0 flex-1">
          <p className="text-2xs tracking-[0.06em] text-fg-muted uppercase">
            {KINDS[node.kind].label}
          </p>
          <h3 className="text-sm font-medium break-words text-fg">{node.name}</h3>
          <p className="mt-0.5 text-2xs text-fg-muted">
            {[node.state, node.at ? formatRelative(node.at) : null].filter(Boolean).join(" · ")}
          </p>
        </div>
        <Pressable
          type="button"
          onClick={onClose}
          aria-label={t("Close")}
          className="rounded p-1 text-fg-muted hover:bg-surface-hover"
        >
          <X size={14} />
        </Pressable>
      </div>
      {node.detail && (
        <p className="max-h-72 overflow-y-auto text-xs whitespace-pre-wrap text-fg-secondary">
          {node.detail}
        </p>
      )}
      <Button size="sm" variant="secondary" icon={<Crosshair size={13} />} onClick={onFocus}>
        {focused ? t("Show everything") : t("Show around this")}
      </Button>
      {around.length > 0 && (
        <div>
          <p className="text-2xs tracking-[0.06em] text-fg-muted uppercase">
            {t("Linked to")} · {around.length}
          </p>
          <ul className="mt-1">
            {around.slice(0, 40).map((other) => (
              <li key={other.id}>
                <Pressable
                  type="button"
                  onClick={() => onPick(other.id)}
                  className="flex w-full items-center gap-2 rounded px-1 py-0.5 text-left text-xs hover:bg-surface-hover"
                >
                  <span
                    className="size-2 shrink-0 rounded-full"
                    style={{ background: KINDS[other.kind].color }}
                  />
                  <span className="min-w-0 flex-1 truncate text-fg-secondary">{other.name}</span>
                </Pressable>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** Ask Ops about what is on the map: it starts a conversation (the Talk tab shows it). */
function Ask({
  teamId,
  about,
  onAsked,
}: {
  teamId: string;
  about: Node | null;
  onAsked: () => void;
}) {
  const [text, setText] = useState("");
  const [, setJobId] = useOpsJob(teamId);
  const ask = useMutation({
    mutationFn: () =>
      api.ops.talk(teamId, {
        text: about
          ? `${text.trim()}\n\n(About: ${KINDS[about.kind].label} “${about.name}”)`
          : text.trim(),
      }),
    onSuccess: ({ job }) => {
      setText("");
      setJobId(job.id);
      onAsked();
    },
  });
  return (
    <form
      className="grid content-start gap-2 rounded-lg border border-border-default bg-surface p-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (text.trim()) ask.mutate();
      }}
    >
      <div>
        <h3 className="text-sm font-medium text-fg">{t("Ask Ops")}</h3>
        <p className="mt-0.5 text-xs text-fg-secondary">
          {t(
            "A question about anything on the map starts a conversation; the Talk tab opens on it.",
          )}
        </p>
      </div>
      <div className="flex items-end gap-2">
        <Textarea
          rows={1}
          value={text}
          onChange={(event) => setText(event.target.value)}
          aria-label={t("Ask Ops")}
          placeholder={
            about
              ? t("Ask Ops about {name}…", { name: about.name.slice(0, 40) })
              : t(
                  "Ask Ops anything: what does it know about the shop? Why did the last deploy fail?",
                )
          }
          className="min-h-[40px] flex-1 resize-none"
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              if (text.trim()) ask.mutate();
            }
          }}
        />
        <Button
          type="submit"
          variant="primary"
          icon={<Send size={13} />}
          disabled={!text.trim() || ask.isPending}
        >
          {t("Ask")}
        </Button>
      </div>
      {ask.error && <p className="text-xs text-danger">{(ask.error as Error).message}</p>}
    </form>
  );
}
