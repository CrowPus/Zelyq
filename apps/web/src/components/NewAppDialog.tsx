import { useMutation } from "@tanstack/react-query";
import type { Project } from "@zelyq/core";
import { ArrowLeft, ExternalLink, GitBranch, Sparkles } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { useTeamGitHub } from "../hooks/useTeamGitHub";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import { GitHubRepoPicker } from "./GitHubRepoPicker";
import { TokenField } from "./GitPanel";
import { Button, Dialog, Field, InlineAlert, Input, SegmentedControl, Textarea, toast } from "./ui";

type Template = Awaited<ReturnType<typeof api.listTemplates>>["templates"][number];

/**
 * Two steps, the way people actually decide: first how to start (a stack, or
 * an existing repository), then what to call it. Create comes last.
 */
export function NewAppDialog({
  open,
  initialSource = "stack",
  onOpenChange,
  templates,
  teamId,
  onCreated,
}: {
  open: boolean;
  /** Where it opens: on the stacks, or on importing a repository ("Start from GitHub"). */
  initialSource?: "stack" | "git";
  onOpenChange(open: boolean): void;
  templates: Template[];
  teamId?: string;
  onCreated(project: Project): void | Promise<void>;
}) {
  const [step, setStep] = useState<1 | 2>(1);
  const [source, setSource] = useState<"stack" | "git">("stack");
  const [template, setTemplate] = useState("vite-react");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [gitUrl, setGitUrl] = useState("");
  const [gitToken, setGitToken] = useState("");
  const [tokenSource, setTokenSource] = useState<"paste" | "vault">("paste");
  const [tokenVault, setTokenVault] = useState("");
  const github = useTeamGitHub(teamId);

  useEffect(() => {
    if (open) setSource(initialSource);
  }, [open, initialSource]);

  useEffect(() => {
    if (!open) {
      setStep(1);
      setName("");
      setDescription("");
      setGitUrl("");
      setGitToken("");
    }
  }, [open]);

  const create = useMutation({
    mutationFn: () =>
      api.createProject({
        name: name.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        template: source === "stack" ? template : "vite-react",
        ...(teamId ? { teamId } : {}),
        ...(source === "git"
          ? {
              gitUrl: gitUrl.trim(),
              ...(github.covers(gitUrl)
                ? {}
                : tokenSource === "vault"
                  ? tokenVault
                    ? { gitTokenVault: tokenVault }
                    : {}
                  : gitToken.trim()
                    ? { gitToken: gitToken.trim() }
                    : {}),
            }
          : {}),
      }),
    // Whatever happens, the token does not linger in the page.
    onSettled: () => setGitToken(""),
    onSuccess: async ({ project }) => {
      onOpenChange(false);
      toast.success(t("{name} is ready", { name: project.name }));
      await onCreated(project);
    },
  });

  const canContinue = source === "stack" ? Boolean(template) : /^https?:\/\//.test(gitUrl.trim());
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  function submit(event: FormEvent) {
    event.preventDefault();
    if (step === 1) {
      if (canContinue) setStep(2);
      return;
    }
    if (name.trim()) create.mutate();
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="lg"
      title={t("{step, plural, one {New app} other {Name your app}}", { step })}
      description={
        step === 1
          ? t("Step 1 of 2 · Choose how to start.")
          : t("Step 2 of 2 · {value}", {
              value:
                source === "stack"
                  ? (templates.find((t) => t.name === template)?.title ?? template)
                  : t("From a Git repository"),
            })
      }
      footer={
        <>
          {step === 2 && (
            <Button
              variant="ghost"
              icon={<ArrowLeft size={14} />}
              onClick={() => setStep(1)}
              className="mr-auto"
            >
              {t("Back")}
            </Button>
          )}
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t("Cancel")}
          </Button>
          {step === 1 ? (
            <Button variant="primary" disabled={!canContinue} onClick={() => setStep(2)}>
              {t("Continue")}
            </Button>
          ) : (
            <Button
              variant="primary"
              loading={create.isPending}
              disabled={!name.trim()}
              onClick={() => create.mutate()}
            >
              {source === "git" ? t("Import app") : t("Create app")}
            </Button>
          )}
        </>
      }
    >
      <form onSubmit={submit} className="flex flex-col gap-4">
        {step === 1 ? (
          <>
            <SegmentedControl
              label={t("Start from")}
              value={source}
              onValueChange={(v) => setSource(v as "stack" | "git")}
              options={[
                { value: "stack", label: t("Start from a stack"), icon: <Sparkles size={14} /> },
                { value: "git", label: t("Import from Git"), icon: <GitBranch size={14} /> },
              ]}
              className="w-full"
            />
            {source === "stack" ? (
              <div role="radiogroup" aria-label={t("Stack")} className="grid gap-2 sm:grid-cols-2">
                {/* The default stack first: it is the one already chosen. */}
                {[...templates]
                  .sort((a, b) => Number(b.name === "vite-react") - Number(a.name === "vite-react"))
                  .map((option) => {
                    const active = option.name === template;
                    return (
                      // biome-ignore lint/a11y/useSemanticElements: a card radio, roles set explicitly.
                      <button
                        key={option.name}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        onClick={() => setTemplate(option.name)}
                        onDoubleClick={() => {
                          setTemplate(option.name);
                          setStep(2);
                        }}
                        className={`flex items-start gap-3 rounded-lg border p-3 text-left transition-[border-color,box-shadow,background-color] ${
                          active
                            ? "border-accent bg-accent-subtle shadow-[0_0_0_1px_var(--accent)]"
                            : "border-border-default bg-surface hover:border-border-strong hover:bg-surface-hover"
                        }`}
                      >
                        {option.icon ? (
                          <img
                            src={`/${option.icon}`}
                            alt=""
                            width={36}
                            height={36}
                            className="size-9 shrink-0 object-contain"
                          />
                        ) : (
                          <span
                            aria-hidden
                            className="grid size-9 shrink-0 place-items-center rounded-md bg-surface-active text-sm font-semibold text-fg-secondary"
                          >
                            {option.title.slice(0, 1)}
                          </span>
                        )}
                        <span className="min-w-0">
                          <span className="block text-sm font-medium text-fg">{option.title}</span>
                          <span className="mt-0.5 block text-xs leading-4 text-fg-secondary">
                            {option.description}
                          </span>
                        </span>
                      </button>
                    );
                  })}
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {teamId && (
                  <GitHubRepoPicker
                    teamId={teamId}
                    selected={gitUrl.trim()}
                    onPick={(repo) => {
                      setGitUrl(repo.cloneUrl);
                      if (!name.trim()) setName(repo.fullName.split("/")[1] ?? "");
                    }}
                  />
                )}
                <Field
                  label={t("Repository address")}
                  help={t(
                    "Zelyq clones it and works on a copy. It never pushes, so a read-only token is enough.",
                  )}
                >
                  <Input
                    autoFocus
                    value={gitUrl}
                    onChange={(event) => setGitUrl(event.target.value)}
                    placeholder="https://github.com/you/your-repo.git"
                    inputMode="url"
                  />
                </Field>
                {teamId && github.covers(gitUrl) ? (
                  <p className="text-xs text-fg-secondary">
                    {t("Connected through the team’s GitHub: no token needed.")}
                  </p>
                ) : (
                  teamId && (
                    <TokenField
                      value={gitToken}
                      onChange={setGitToken}
                      teamId={teamId}
                      source={tokenSource}
                      onSource={setTokenSource}
                      vaultName={tokenVault}
                      onVaultName={setTokenVault}
                    />
                  )
                )}
                <p className="text-xs text-fg-muted">
                  {teamId && github.covers(gitUrl)
                    ? t("Cloning can take a minute.")
                    : t("The token is used once and never stored. Cloning can take a minute.")}
                </p>
              </div>
            )}
          </>
        ) : (
          <>
            <Field
              label={t("App name")}
              required
              help={
                slug
                  ? t("Its folder will be called {slug}.", { slug })
                  : t("You can rename it later.")
              }
            >
              <Input
                autoFocus
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={t("Customer portal")}
                maxLength={120}
              />
            </Field>
            <Field
              label={t("Description")}
              help={t(
                "What the app is for, who uses it, and anything the agent should always keep in mind. The agent reads it with every message.",
              )}
            >
              <Textarea
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                maxLength={2000}
                rows={3}
              />
            </Field>
            {source === "git" && (
              <p className="flex items-center gap-1.5 text-xs text-fg-secondary">
                <ExternalLink size={12} /> {gitUrl.trim()}
              </p>
            )}
            {create.isError && (
              <InlineAlert tone="danger" title={t("The app could not be created")}>
                {(create.error as Error).message}
              </InlineAlert>
            )}
          </>
        )}
        {/* Enter submits the step. */}
        <button type="submit" hidden aria-hidden tabIndex={-1} />
      </form>
    </Dialog>
  );
}
