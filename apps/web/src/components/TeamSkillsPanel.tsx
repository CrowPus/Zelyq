import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { GithubSkillPreview, RefusedSkill, TeamSkillSummary } from "@zelyq/core";
import {
  CircleAlert,
  FolderUp,
  GraduationCap,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { buildSkillUploadFiles } from "../lib/files";
import { t } from "../lib/i18n";
import { Badge, Button, Checkbox, confirmAction, Input, RelativeTime, Select, Spinner } from "./ui";

/**
 * Team settings → Skills: what the team's agent knows how to do beyond Zelyq's own skills.
 * Installed from a GitHub repository (the skill folders Claude Code installs: a folder with a
 * SKILL.md) or uploaded as a folder; they work from the next message, in this team's apps only.
 */
export function TeamSkillsPanel({ teamId, canManage }: { teamId: string; canManage: boolean }) {
  const queryClient = useQueryClient();
  const skills = useQuery({
    queryKey: ["team-skills", teamId],
    queryFn: () => api.teamSkills.list(teamId),
    enabled: Boolean(teamId),
  });
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ["team-skills", teamId] });
  const [notice, setNotice] = useState<string | null>(null);
  const [checkerChosen, setCheckerChosen] = useState(true);
  const onCheckerChanged = useCallback((chosen: boolean) => setCheckerChosen(chosen), []);

  const update = useMutation({
    mutationFn: (name: string) => api.teamSkills.update(teamId, name),
    onSuccess: ({ skill, changed }) => {
      setNotice(
        changed
          ? t("{name} is updated. The next message uses the new version.", { name: skill.name })
          : t("{name} is already the newest version.", { name: skill.name }),
      );
      refresh();
    },
  });
  const check = useMutation({
    mutationFn: (name: string) => api.teamSkills.check(teamId, name),
    onSuccess: () => {
      setNotice(null);
      refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (name: string) => api.teamSkills.remove(teamId, name),
    onSuccess: () => {
      setNotice(null);
      refresh();
    },
  });

  const list = skills.data?.skills ?? [];

  return (
    <section aria-label={t("Skills")}>
      <h2 className="text-sm font-medium text-fg">{t("Skills")}</h2>
      <p className="mt-0.5 text-xs text-fg-secondary">
        {t(
          "Skills teach this team’s agent how to do a kind of task: a document format, a house style, a framework. Install them from a GitHub repository (the same skill folders Claude Code uses) or upload a folder. Each one is checked by the team’s AI first: only skills for making software, with nothing harmful in them, are installed. They work from the next message, in this team’s apps only, and count toward the plan’s storage.",
        )}
      </p>

      <SkillCheckerBox teamId={teamId} canManage={canManage} onChanged={onCheckerChanged} />
      {canManage && (
        <InstallFromGithub teamId={teamId} onInstalled={refresh} ready={checkerChosen} />
      )}
      {canManage && <UploadFolder teamId={teamId} onUploaded={refresh} />}

      <div className="mt-5 overflow-hidden rounded-lg border border-border-default bg-surface">
        {skills.isLoading && (
          <div className="flex items-center gap-2 px-4 py-6 text-xs text-fg-muted">
            <Spinner /> {t("Loading skills…")}
          </div>
        )}
        {skills.isError && (
          <p className="px-4 py-4 text-xs text-danger">{(skills.error as Error).message}</p>
        )}
        {!skills.isLoading && !skills.isError && list.length === 0 && (
          <p className="px-4 py-5 text-xs text-fg-secondary">
            {t("No skills installed yet. The agent uses Zelyq’s own skills.")}
          </p>
        )}
        {list.map((skill) => (
          <SkillRow
            key={skill.name}
            skill={skill}
            canManage={canManage}
            busy={
              (update.isPending && update.variables === skill.name) ||
              (remove.isPending && remove.variables === skill.name) ||
              (check.isPending && check.variables === skill.name)
            }
            onCheck={() => {
              setNotice(null);
              check.mutate(skill.name);
            }}
            onUpdate={() => {
              setNotice(null);
              update.mutate(skill.name);
            }}
            onRemove={async () => {
              const yes = await confirmAction({
                title: t("Remove {name}?", { name: skill.name }),
                description: t(
                  "The agent stops using it from the next message. You can install it again later.",
                ),
                confirmLabel: t("Remove skill"),
                danger: true,
              });
              if (yes) remove.mutate(skill.name);
            }}
          />
        ))}
      </div>
      {notice && <p className="mt-2 text-xs text-success">{notice}</p>}
      {(update.isError || remove.isError || check.isError) && (
        <p className="mt-2 flex items-start gap-1 text-xs text-danger">
          <CircleAlert size={13} strokeWidth={1.75} className="mt-px shrink-0" />
          {((update.error ?? remove.error ?? check.error) as Error).message}
        </p>
      )}
    </section>
  );
}

function SkillRow({
  skill,
  canManage,
  busy,
  onUpdate,
  onCheck,
  onRemove,
}: {
  skill: TeamSkillSummary;
  canManage: boolean;
  busy: boolean;
  onUpdate(): void;
  onCheck(): void;
  onRemove(): void;
}) {
  const source = skill.source;
  const usable = skill.review?.allowed === true;
  return (
    <div className="flex items-start gap-3 border-b border-border-default px-4 py-3 last:border-b-0">
      <GraduationCap size={15} strokeWidth={1.75} className="mt-0.5 shrink-0 text-fg-muted" />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium break-words text-fg">{skill.name}</p>
        <p className="mt-0.5 text-xs break-words text-fg-secondary">{skill.description}</p>
        <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs text-fg-muted">
          {source.kind === "github" ? (
            <a
              href={`https://github.com/${source.repo}/tree/${source.commit}${source.path ? `/${source.path}` : ""}`}
              target="_blank"
              rel="noreferrer"
              className="break-all underline underline-offset-2 hover:text-fg"
            >
              {t("From {repo} ({ref}, {commit})", {
                repo: source.repo,
                ref: source.ref,
                commit: source.commit.slice(0, 7),
              })}
            </a>
          ) : (
            <span>{t("Uploaded folder")}</span>
          )}
          <span aria-hidden>·</span>
          <span>
            {t("{count, plural, one {# file} other {# files}}", { count: skill.fileCount })}
          </span>
          <span aria-hidden>·</span>
          <span>{sizeOf(skill.bytes)}</span>
          <span aria-hidden>·</span>
          <RelativeTime value={skill.installedAt} />
        </p>
        {usable ? (
          <p className="mt-1 flex items-start gap-1 text-2xs text-success">
            <ShieldCheck size={12} strokeWidth={1.75} className="mt-px shrink-0" />
            {skill.review?.by
              ? t("Checked by {by}: {reason}", { by: skill.review.by, reason: skill.review.reason })
              : t("Checked: {reason}", { reason: skill.review?.reason ?? "" })}
          </p>
        ) : (
          <p className="mt-1 flex items-start gap-1 text-2xs text-warning">
            <CircleAlert size={12} strokeWidth={1.75} className="mt-px shrink-0" />
            {skill.review
              ? t("The agent does not use this skill: {reason}", { reason: skill.review.reason })
              : t("Not checked yet, so the agent does not use it. Check it to start using it.")}
          </p>
        )}
      </div>
      {canManage && (
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
          {!usable && (
            <Button
              size="sm"
              variant="secondary"
              icon={<ShieldCheck size={13} strokeWidth={1.75} />}
              disabled={busy}
              onClick={onCheck}
            >
              {busy ? t("Checking…") : t("Check")}
            </Button>
          )}
          {source.kind === "github" && (
            <Button
              size="sm"
              variant="ghost"
              icon={<RefreshCw size={13} strokeWidth={1.75} />}
              disabled={busy}
              onClick={onUpdate}
              title={t("Fetch the newest version from {ref}", { ref: source.ref })}
            >
              {t("Update")}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            icon={<Trash2 size={13} strokeWidth={1.75} />}
            disabled={busy}
            onClick={onRemove}
            aria-label={t("Remove {name}", { name: skill.name })}
          >
            <span className="hidden sm:inline">{t("Remove")}</span>
          </Button>
        </div>
      )}
    </div>
  );
}

/** A size in plain words. */
function sizeOf(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** A repository name, the same in every language. */
const EXAMPLE_REPOSITORY = "anthropics/skills";

function InstallFromGithub({
  teamId,
  onInstalled,
  ready,
}: {
  teamId: string;
  onInstalled(): void;
  /** An AI is chosen for checking skills; without one nothing can be installed. */
  ready: boolean;
}) {
  const [source, setSource] = useState("");
  const [preview, setPreview] = useState<{ source: string; result: GithubSkillPreview } | null>(
    null,
  );
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [done, setDone] = useState<string | null>(null);
  const [refused, setRefused] = useState<RefusedSkill[]>([]);

  const find = useMutation({
    mutationFn: (value: string) => api.teamSkills.preview(teamId, value),
    onSuccess: ({ preview: result }, value) => {
      setPreview({ source: value, result });
      // One skill: it is what they came for. Several: they pick, so the prompt stays short.
      setChosen(new Set(result.skills.length === 1 ? [result.skills[0]!.path] : []));
    },
  });
  const install = useMutation({
    mutationFn: () =>
      api.teamSkills.install(teamId, {
        source: preview!.source,
        commit: preview!.result.commit,
        paths: [...chosen],
      }),
    onSuccess: ({ skills, refused: turnedDown }) => {
      setDone(
        skills.length
          ? t(
              "Installed {names}. The agent can use {count, plural, one {it} other {them}} from the next message.",
              { names: skills.map((skill) => skill.name).join(", "), count: skills.length },
            )
          : null,
      );
      setRefused(turnedDown);
      setPreview(null);
      setSource("");
      setChosen(new Set());
      onInstalled();
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setDone(null);
    setRefused([]);
    install.reset();
    if (source.trim()) find.mutate(source.trim());
  };
  const toggle = (path: string, on: boolean) =>
    setChosen((current) => {
      const next = new Set(current);
      if (on) next.add(path);
      else next.delete(path);
      return next;
    });
  const all = preview?.result.skills ?? [];

  return (
    <div className="mt-4 rounded-lg border border-border-default bg-surface p-4">
      <p className="text-sm font-medium text-fg">{t("Install from GitHub")}</p>
      <p className="mt-0.5 text-xs text-fg-secondary">
        {t(
          "Paste a repository (owner/repo) or the address of one skill’s folder. Zelyq lists the skills in it before anything is installed. For a private repository, connect the team’s GitHub in Integrations first.",
        )}
      </p>
      <form onSubmit={submit} className="mt-3 flex flex-col gap-2 sm:flex-row">
        <Input
          value={source}
          onChange={(event) => setSource(event.target.value)}
          placeholder={EXAMPLE_REPOSITORY}
          aria-label={t("GitHub repository")}
          className="min-w-0 sm:flex-1"
          spellCheck={false}
          autoCapitalize="off"
        />
        <Button
          type="submit"
          size="sm"
          variant="secondary"
          icon={find.isPending ? <Spinner /> : <Search size={13} strokeWidth={1.75} />}
          disabled={find.isPending || !source.trim()}
        >
          {find.isPending ? t("Looking…") : t("Find skills")}
        </Button>
      </form>
      {find.isError && (
        <p className="mt-2 flex items-start gap-1 text-xs text-danger">
          <CircleAlert size={13} strokeWidth={1.75} className="mt-px shrink-0" />
          {(find.error as Error).message}
        </p>
      )}

      {preview && (
        <div className="mt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-fg-secondary">
              {t("{count, plural, one {# skill} other {# skills}} in {repo} ({ref}, {commit})", {
                count: all.length,
                repo: preview.result.repo,
                ref: preview.result.ref,
                commit: preview.result.commit.slice(0, 7),
              })}
            </p>
            {all.length > 1 && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  setChosen(
                    chosen.size === all.length ? new Set() : new Set(all.map((s) => s.path)),
                  )
                }
              >
                {chosen.size === all.length ? t("Clear") : t("Choose all")}
              </Button>
            )}
          </div>
          {all.length > 0 && (
            <ul className="mt-2 max-h-80 divide-y divide-border-default overflow-y-auto rounded-md border border-border-default">
              {all.map((skill) => {
                const id = `skill-${skill.path || "root"}`;
                return (
                  <li key={skill.path} className="flex items-start gap-3 px-3 py-2.5">
                    <div className="pt-0.5">
                      <Checkbox
                        id={id}
                        checked={chosen.has(skill.path)}
                        onCheckedChange={(on) => toggle(skill.path, on)}
                        label={skill.name}
                      />
                    </div>
                    <label htmlFor={id} className="min-w-0 flex-1 cursor-pointer">
                      <span className="flex flex-wrap items-center gap-1.5 text-sm text-fg">
                        <span className="break-words">{skill.name}</span>
                        {skill.installed && (
                          <Badge tone="info">{t("Installed: replaces it")}</Badge>
                        )}
                      </span>
                      <span className="mt-0.5 block text-xs break-words text-fg-secondary">
                        {skill.description}
                      </span>
                      <span className="mt-0.5 block text-2xs break-all text-fg-muted">
                        {skill.path || "/"} ·{" "}
                        {t("{count, plural, one {# file} other {# files}}", {
                          count: skill.fileCount,
                        })}
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
          {preview.result.skipped.length > 0 && (
            <div className="mt-2 rounded-md border border-warning/25 bg-warning-subtle px-3 py-2 text-xs text-warning">
              <p className="flex items-start gap-1 font-medium">
                <CircleAlert size={13} strokeWidth={1.75} className="mt-px shrink-0" />
                {t("{count, plural, one {# folder} other {# folders}} cannot be installed", {
                  count: preview.result.skipped.length,
                })}
              </p>
              <ul className="mt-1 space-y-1 pl-4">
                {preview.result.skipped.map((entry) => (
                  <li key={entry.path} className="break-words">
                    <span className="font-medium">{entry.path}</span>: {entry.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <p className="mt-3 text-2xs text-fg-muted">
            {t(
              "Install skills only from people you trust: the agent follows a skill’s instructions when a task matches it.",
            )}
          </p>
          {!ready && (
            <p className="mt-1 text-xs text-warning">
              {t("Choose the AI that checks skills (above) to install.")}
            </p>
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={chosen.size === 0 || install.isPending || !ready}
              onClick={() => install.mutate()}
              icon={install.isPending ? <Spinner /> : undefined}
            >
              {install.isPending
                ? t("Checking and installing…")
                : t("Install {count, plural, one {# skill} other {# skills}}", {
                    count: chosen.size,
                  })}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={install.isPending}
              onClick={() => setPreview(null)}
            >
              {t("Cancel")}
            </Button>
          </div>
          {install.isError && (
            <p className="mt-2 flex items-start gap-1 text-xs text-danger">
              <CircleAlert size={13} strokeWidth={1.75} className="mt-px shrink-0" />
              {(install.error as Error).message}
            </p>
          )}
        </div>
      )}
      {done && <p className="mt-3 text-xs text-success">{done}</p>}
      {refused.length > 0 && (
        <div className="mt-3 rounded-md border border-warning/25 bg-warning-subtle px-3 py-2 text-xs text-warning">
          <p className="flex items-start gap-1 font-medium">
            <CircleAlert size={13} strokeWidth={1.75} className="mt-px shrink-0" />
            {t("{count, plural, one {# skill was} other {# skills were}} not installed", {
              count: refused.length,
            })}
          </p>
          <ul className="mt-1 space-y-1 pl-4">
            {refused.map((entry) => (
              <li key={entry.path} className="break-words">
                <span className="font-medium">{entry.name}</span>: {entry.reason}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function UploadFolder({ teamId, onUploaded }: { teamId: string; onUploaded(): void }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [done, setDone] = useState<string | null>(null);
  useEffect(() => {
    if (inputRef.current) {
      (inputRef.current as HTMLInputElement & { webkitdirectory: boolean }).webkitdirectory = true;
    }
  }, []);
  const upload = useMutation({
    // A File[] captured before the input is reset (a FileList would be emptied by then).
    mutationFn: async (files: File[]) =>
      api.teamSkills.upload(teamId, { files: await buildSkillUploadFiles(files) }),
    onSuccess: ({ skill }) => {
      setDone(
        t(
          "Installed {names}. The agent can use {count, plural, one {it} other {them}} from the next message.",
          {
            names: skill.name,
            count: 1,
          },
        ),
      );
      onUploaded();
    },
  });
  return (
    <div className="mt-2">
      <input
        ref={inputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(event) => {
          setDone(null);
          const files = Array.from(event.target.files ?? []);
          if (files.length > 0) upload.mutate(files);
          event.target.value = "";
        }}
      />
      <Button
        size="sm"
        variant="ghost"
        icon={upload.isPending ? <Spinner /> : <FolderUp size={13} strokeWidth={1.75} />}
        disabled={upload.isPending}
        onClick={() => inputRef.current?.click()}
      >
        {upload.isPending ? t("Uploading…") : t("Upload a skill folder")}
      </Button>
      {upload.isError && (
        <p className="mt-1 flex items-start gap-1 text-xs text-danger">
          <CircleAlert size={13} strokeWidth={1.75} className="mt-px shrink-0" />
          {(upload.error as Error).message}
        </p>
      )}
      {done && <p className="mt-1 text-xs text-success">{done}</p>}
    </div>
  );
}

/**
 * The AI that checks every skill before it is installed. The team's admin picks it: there is no
 * default, so a check never runs on an AI or a key nobody assigned to it. Only providers this team
 * has a key for are offered, each saying whose key it would use.
 */
function SkillCheckerBox({
  teamId,
  canManage,
  onChanged,
}: {
  teamId: string;
  canManage: boolean;
  onChanged(chosen: boolean): void;
}) {
  const queryClient = useQueryClient();
  const state = useQuery({
    queryKey: ["skill-checker", teamId],
    queryFn: () => api.teamSkills.checker(teamId),
    enabled: Boolean(teamId),
  });
  const providers = useQuery({
    queryKey: ["providers", teamId],
    queryFn: () => api.getProviders(teamId),
    enabled: Boolean(teamId),
  });
  const current = state.data?.checker ?? null;
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [editing, setEditing] = useState(false);

  // Installs need a chosen AI whose team key is still there.
  const ready = Boolean(current) && state.data?.keys[current?.provider ?? ""] === "team";
  useEffect(() => {
    onChanged(ready);
  }, [ready, onChanged]);

  const save = useMutation({
    mutationFn: () => api.teamSkills.setChecker(teamId, { provider, model }),
    onSuccess: (next) => {
      queryClient.setQueryData(["skill-checker", teamId], next);
      setEditing(false);
    },
  });

  const labelOf = (id: string) =>
    providers.data?.providers.find((entry) => entry.id === id)?.label ?? id;
  // Only the team's own keys (Team settings → AI keys), never the server's.
  const usable = (providers.data?.providers ?? []).filter(
    (entry) => state.data?.keys[entry.id] === "team",
  );
  const chosenProvider = providers.data?.providers.find((entry) => entry.id === provider);
  const models = chosenProvider?.models?.length
    ? chosenProvider.models.map((option) => ({ value: option.value, label: option.label }))
    : chosenProvider
      ? [{ value: chosenProvider.defaultModel, label: chosenProvider.defaultModel }]
      : [];

  const startEditing = () => {
    const first = current?.provider ?? usable[0]?.id ?? "";
    setProvider(first);
    setModel(
      current?.provider === first
        ? current.model
        : (providers.data?.providers.find((entry) => entry.id === first)?.defaultModel ?? ""),
    );
    save.reset();
    setEditing(true);
  };

  return (
    <div className="mt-4 rounded-lg border border-border-default bg-surface p-4">
      <p className="flex items-center gap-1.5 text-sm font-medium text-fg">
        <ShieldCheck size={14} strokeWidth={1.75} className="shrink-0 text-fg-muted" />
        {t("AI that checks skills")}
      </p>
      <p className="mt-0.5 text-xs text-fg-secondary">
        {t(
          "Every skill is read by this AI before it is installed, with the team’s own key for it (Team settings → AI keys). Only this AI is used for that, never a server key. Nothing is installed until one is chosen.",
        )}
      </p>
      {state.isLoading && (
        <p className="mt-2 flex items-center gap-2 text-xs text-fg-muted">
          <Spinner /> {t("Loading…")}
        </p>
      )}
      {!state.isLoading && !editing && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          {current ? (
            <p className="text-xs text-fg">
              {state.data?.keys[current.provider] === "team"
                ? t("{provider} · {model}, with the team’s own key", {
                    provider: labelOf(current.provider),
                    model: current.model,
                  })
                : t(
                    "{provider} · {model}: the team has no key of its own for it any more, so no skill can be installed. Add it in AI keys, or choose another.",
                    { provider: labelOf(current.provider), model: current.model },
                  )}
            </p>
          ) : (
            <p className="flex items-start gap-1 text-xs text-warning">
              <CircleAlert size={13} strokeWidth={1.75} className="mt-px shrink-0" />
              {t("None chosen yet, so no skill can be installed.")}
            </p>
          )}
          {canManage && (
            <Button size="sm" variant="secondary" onClick={startEditing}>
              {current ? t("Change") : t("Choose an AI")}
            </Button>
          )}
        </div>
      )}
      {editing && (
        <div className="mt-3 space-y-2">
          {usable.length === 0 ? (
            <p className="text-xs text-warning">
              {t(
                "This team has no AI key of its own yet. Add one in Team settings → AI keys first.",
              )}
            </p>
          ) : (
            <div className="flex flex-col gap-2 sm:flex-row">
              <Select
                value={provider}
                onValueChange={(next) => {
                  setProvider(next);
                  setModel(
                    providers.data?.providers.find((entry) => entry.id === next)?.defaultModel ??
                      "",
                  );
                }}
                aria-label={t("Provider")}
                className="sm:w-72"
                options={usable.map((entry) => ({
                  value: entry.id,
                  label: entry.label,
                  description: t("Team’s own key"),
                }))}
              />
              <Select
                value={model}
                onValueChange={setModel}
                aria-label={t("Model")}
                className="min-w-0 sm:flex-1"
                options={models}
              />
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={!provider || !model || save.isPending}
              onClick={() => save.mutate()}
            >
              {t("Save")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
              {t("Cancel")}
            </Button>
          </div>
          {save.isError && <p className="text-xs text-danger">{(save.error as Error).message}</p>}
        </div>
      )}
    </div>
  );
}
