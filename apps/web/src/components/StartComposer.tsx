import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUp,
  ChevronDown,
  Compass,
  FileText,
  Globe,
  HardHat,
  ImageIcon,
  InfinityIcon,
  Layers,
  Mic,
  Paperclip,
  Server,
  Smartphone,
  Sparkles,
  Square,
  X,
  Zap,
} from "lucide-react";
import { type DragEvent, type FormEvent, lazy, Suspense, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { hasNoAiKey } from "../lib/ai-keys";
import { ApiError, api } from "../lib/api";
import { t } from "../lib/i18n";
import { useTeamPaths } from "../lib/routes";
import {
  ATTACH_ACCEPT,
  lineCount,
  nameFromPrompt,
  PASTE_AS_FILE_CHARS,
  pastedFile,
  type StartModes,
  savePending,
} from "../lib/start-prompt";
import { useTypewriter } from "../lib/use-typewriter";
import { useVoiceInput } from "../lib/use-voice-input";
import { insertTranscript } from "../lib/voice";
import { BrandIcon } from "./BrandIcon";
import type { ModelChoice } from "./ModelPicker";
import { NoAiKeyNotice } from "./NoAiKeyNotice";
import {
  IconButton,
  Menu,
  MenuCheckItem,
  MenuLabel,
  MenuSeparator,
  Pressable,
  Spinner,
  Textarea,
} from "./ui";

type Template = Awaited<ReturnType<typeof api.listTemplates>>["templates"][number];

/** The kinds of app a person picks from, each one of Zelyq's stacks. */
const KINDS = [
  { template: "vite-react", label: () => t("Website"), icon: Globe },
  { template: "nextjs", label: () => t("Next.js app"), icon: Zap },
  { template: "expo-react-native", label: () => t("Mobile app"), icon: Smartphone },
  { template: "react-fastapi", label: () => t("Full-stack app"), icon: Server },
] as const;

/** Its list arrives with the team's providers, after the page has drawn: its code waits too. */
const ModelPicker = lazy(async () => ({ default: (await import("./ModelPicker")).ModelPicker }));

/** What the empty box types out: real starts, across the kinds of app Zelyq builds. */
const EXAMPLES = [
  () => t("A booking page for a hair salon"),
  () => t("A recipe app with a weekly meal planner"),
  () => t("A portfolio for a wedding photographer"),
  () => t("A dashboard to track my shop’s sales"),
  () => t("A mobile app to log my workouts"),
  () => t("A landing page for a coffee subscription"),
  () => t("An inventory tracker for a small bakery"),
];

const MAX_FILES = 10;
/** The server's limit for one attachment. */
const MAX_FILE_BYTES = 8 * 1024 * 1024;
/** Phones have no Shift+Enter: there, Enter is a new line and the arrow sends. */
const touchFirst = () =>
  typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches;

/**
 * "What will you build today?" — the Apps page starts here, as other builders do: type what you
 * want (attach files, paste a long brief) and send. The app is made, named from the prompt, and
 * opened with that message already going to the agent. No form to fill first.
 */
export function StartComposer({
  teamId,
  templates,
  onImport,
  onBlank,
}: {
  teamId: string | undefined;
  templates: Template[];
  /** "Import from Git": the import dialog (any Git host). */
  onImport(): void;
  /** "Blank app": the dialog that names an empty app. */
  onBlank(): void;
}) {
  const navigate = useNavigate();
  const p = useTeamPaths();
  const queryClient = useQueryClient();
  const [text, setText] = useState("");
  // Ideas typed into the empty box, one after another, as other builders do.
  const examples = useState(() => EXAMPLES.map((example) => example()))[0];
  const typed = useTypewriter(examples, text.length === 0);
  const [files, setFiles] = useState<File[]>([]);
  const [template, setTemplate] = useState("vite-react");
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [modes, setModes] = useState<StartModes>({});
  /** The model for this app, from the team's providers that have a key; none: the team default. */
  const [model, setModel] = useState<ModelChoice | null>(null);
  const providers = useQuery({
    queryKey: ["providers", teamId],
    queryFn: () => api.getProviders(teamId),
    staleTime: 60_000,
  });
  const noKey = hasNoAiKey(providers);
  // Whether voice input can run for the team (its own key, or the server's where it may).
  const readiness = useQuery({
    queryKey: ["ai-readiness", teamId],
    queryFn: () => api.aiReadiness(teamId as string),
    enabled: Boolean(teamId),
    staleTime: 60_000,
  });
  /** Pressed the microphone without a key for voice input. */
  const [voiceNotice, setVoiceNotice] = useState(false);
  const voice = useVoiceInput({
    transcribe: (input) => api.transcribeTeamVoice(teamId!, input),
    onText: (spoken) => {
      const box = textareaRef.current;
      setText((current) => {
        const at = box?.selectionStart ?? current.length;
        const inserted = insertTranscript(current, spoken, at, box?.selectionEnd ?? at);
        requestAnimationFrame(() => {
          box?.focus();
          box?.setSelectionRange(inserted.cursor, inserted.cursor);
        });
        return inserted.value;
      });
    },
  });
  const recording = voice.state === "recording";
  const listening = voice.state === "requesting" || voice.state === "transcribing";
  // The chat's own choices: Engineer builds, Architect plans first; Auto needs one of them.
  const mode = modes.architect
    ? { label: t("Architect"), icon: Compass }
    : modes.engineer
      ? { label: t("Engineer"), icon: HardHat }
      : { label: t("Mode"), icon: Sparkles };
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  /** Made already on a try whose files then failed: the retry uses it rather than a second app. */
  const madeRef = useRef<{ id: string; template: string; name: string } | null>(null);

  const known = new Set(templates.map((option) => option.name));
  const kinds = KINDS.filter((kind) => known.size === 0 || known.has(kind.template));
  const current = KINDS.find((kind) => kind.template === template) ?? KINDS[0];

  function addFiles(list: FileList | File[]) {
    const incoming = Array.from(list);
    setFiles((previous) => [...previous, ...incoming].slice(0, MAX_FILES));
    if (files.length + incoming.length > MAX_FILES) {
      setError(t("Up to {count} files at a time.", { count: MAX_FILES }));
    }
  }

  const start = useMutation({
    mutationFn: async () => {
      const prompt = text.trim();
      const create = (name: string) =>
        api.createProject({
          name,
          ...(prompt && !prompt.startsWith("/") ? { description: prompt.slice(0, 2000) } : {}),
          template,
          ...(teamId ? { teamId } : {}),
        });
      // Checked before anything is made, so a file that cannot go leaves no app behind.
      const tooBig = files.find((file) => file.size > MAX_FILE_BYTES);
      if (tooBig) {
        throw new Error(t("{name} is larger than 8 MB.", { name: tooBig.name }));
      }
      // With nothing typed, a pasted brief names the app by its first line, not "Pasted text".
      const pasted = files.find((file) => file.name.startsWith("Pasted text"));
      // What the app is about: the words typed, or else the brief that was pasted.
      const request = prompt || (pasted ? await pasted.text() : "");
      // A name at once, from the words; the model's better one replaces it moments later.
      const name = nameFromPrompt(request || files[0]?.name.replace(/\.[^.]+$/, "") || "");
      const made = madeRef.current?.template === template ? madeRef.current : null;
      // Nobody picked this name, so a clash is not theirs to solve: take the
      // free one the server suggests ("Todo app 2").
      const project = made
        ? made
        : (
            await create(name).catch((caught: unknown) => {
              const suggestion =
                caught instanceof ApiError ? caught.details?.suggestion : undefined;
              if (typeof suggestion !== "string") throw caught;
              return create(suggestion);
            })
          ).project;
      madeRef.current = { id: project.id, template, name: project.name };
      if (model) {
        await api.updateProject(project.id, {
          modelProvider: model.provider,
          model: model.model ?? null,
        });
      }
      const attachments = [];
      const { fileToBase64 } = await import("../lib/base64");
      for (const file of files) {
        const { attachment } = await api.uploadAttachment(project.id, {
          filename: file.name,
          mimeType: file.type || "text/plain",
          data: await fileToBase64(file),
        });
        attachments.push(attachment);
      }
      // The app's chat sends it as soon as it is connected.
      savePending(project.id, {
        // Files alone still need words to go with them.
        text: prompt || t("Build the app described in the attached files."),
        attachments,
        ...(modes.engineer || modes.architect ? { modes } : {}),
      });
      madeRef.current = null;
      return { project, request };
    },
    onSuccess: ({ project, request }) => {
      void queryClient.invalidateQueries({ queryKey: ["projects"] });
      navigate(p.app(project.id));
      // Named from what it is about, the way other builders do; the title updates when it lands.
      if (request.trim() && !request.trim().startsWith("/")) {
        void api
          .nameAppFromRequest(project.id, {
            request: request.slice(0, 20_000),
            provisional: project.name,
          })
          .then(() =>
            Promise.all([
              queryClient.invalidateQueries({ queryKey: ["project", project.id] }),
              queryClient.invalidateQueries({ queryKey: ["projects"] }),
            ]),
          )
          .catch(() => undefined);
      }
    },
    onError: (caught) =>
      setError(caught instanceof Error ? caught.message : t("The app could not be started.")),
  });

  const hasContent = text.trim().length > 0 || files.length > 0;
  const canSend = hasContent && !start.isPending && !recording && !listening;

  function submit(event?: FormEvent) {
    event?.preventDefault();
    if (!canSend) return;
    setError(null);
    // No key, no agent: the notice below already says where to add one.
    if (noKey) return;
    start.mutate();
  }

  function onDrop(event: DragEvent) {
    event.preventDefault();
    setDragging(false);
    if (event.dataTransfer.files.length) addFiles(event.dataTransfer.files);
  }

  return (
    <section aria-labelledby="start-title" className="mx-auto w-full max-w-3xl pt-6 pb-10 sm:pt-12">
      <h1
        id="start-title"
        className="text-center text-3xl font-semibold tracking-tight text-fg sm:text-4xl"
      >
        {t("What will you build today?")}
      </h1>
      <p className="mt-2 text-center text-sm text-fg-secondary">
        {t("Describe it and send. The agent builds it in its own app, with files you keep.")}
      </p>

      <form
        onSubmit={submit}
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        className={`mt-6 rounded-2xl border bg-surface shadow-lg shadow-black/5 transition-[border-color,box-shadow] focus-within:border-primary/60 focus-within:ring-4 focus-within:ring-primary/10 ${
          dragging ? "border-primary border-dashed" : "border-border-default"
        }`}
      >
        {files.length > 0 && (
          <ul className="flex flex-wrap gap-2 px-3 pt-3" aria-label={t("Attached files")}>
            {files.map((file, index) => (
              <FileChip
                // biome-ignore lint/suspicious/noArrayIndexKey: files can share a name
                key={`${file.name}-${index}`}
                file={file}
                onRemove={() => setFiles((previous) => previous.filter((_, at) => at !== index))}
              />
            ))}
          </ul>
        )}
        <label htmlFor="start-prompt" className="sr-only">
          {t("What do you want to build?")}
        </label>
        <Textarea
          id="start-prompt"
          ref={textareaRef}
          value={text}
          rows={3}
          maxLength={20_000}
          onChange={(event) => setText(event.target.value)}
          onPaste={(event) => {
            const pasted = event.clipboardData.getData("text/plain");
            if (pasted.length > PASTE_AS_FILE_CHARS) {
              // Long text goes along as a file, so the box stays readable.
              event.preventDefault();
              addFiles([
                pastedFile(
                  pasted,
                  files.map((file) => file.name),
                ),
              ]);
              return;
            }
            if (event.clipboardData.files.length) {
              event.preventDefault();
              addFiles(event.clipboardData.files);
            }
          }}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing &&
              !touchFirst()
            ) {
              event.preventDefault();
              submit();
            }
          }}
          placeholder={
            typed === null
              ? t("Describe the app you want, e.g. a booking page for a hair salon…")
              : `${typed}|`
          }
          className="block max-h-72 min-h-[5.5rem] !rounded-2xl !border-0 !bg-transparent !px-4 !pt-3.5 !pb-1 !text-base !shadow-none focus-visible:!shadow-none focus-visible:!border-0 !outline-none"
        />
        <div className="flex items-center gap-1.5 px-2.5 pb-2.5">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={ATTACH_ACCEPT}
            className="hidden"
            onChange={(event) => {
              if (event.target.files) addFiles(event.target.files);
              event.target.value = "";
            }}
          />
          <IconButton
            label={t("Attach files")}
            onClick={() => fileInputRef.current?.click()}
            disabled={start.isPending}
          >
            <Paperclip size={16} />
          </IconButton>
          <Menu
            trigger={
              <Pressable
                aria-label={t("Kind of app: {kind}", { kind: current.label() })}
                className="inline-flex h-8 items-center gap-1.5 rounded-full border border-border-default px-3 text-xs text-fg-secondary transition-colors hover:bg-surface-subtle hover:text-fg"
              >
                <current.icon size={13} aria-hidden />
                {current.label()}
                <ChevronDown size={12} aria-hidden />
              </Pressable>
            }
          >
            {kinds.map((kind) => (
              <MenuCheckItem
                key={kind.template}
                checked={kind.template === template}
                onSelect={() => setTemplate(kind.template)}
              >
                <span className="flex items-center gap-2">
                  <kind.icon size={14} className="text-fg-muted" /> {kind.label()}
                </span>
              </MenuCheckItem>
            ))}
          </Menu>
          <Menu
            trigger={
              <Pressable
                aria-label={`${mode.label}: ${t("How the agent works")}`}
                className={`inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-xs transition-colors hover:bg-surface-subtle hover:text-fg ${
                  modes.engineer || modes.architect
                    ? "border-primary/40 bg-primary/5 text-primary"
                    : "border-border-default text-fg-secondary"
                }`}
              >
                <mode.icon size={13} aria-hidden />
                {mode.label}
                {modes.auto && <InfinityIcon size={13} aria-label={t("Auto")} />}
                <ChevronDown size={12} aria-hidden />
              </Pressable>
            }
          >
            <MenuLabel>{t("How the agent works")}</MenuLabel>
            <MenuCheckItem
              checked={Boolean(modes.engineer)}
              hint={t("Builds")}
              onSelect={() =>
                setModes((was) =>
                  was.engineer ? {} : { engineer: true, ...(was.auto ? { auto: true } : {}) },
                )
              }
            >
              <span className="flex items-center gap-2">
                <HardHat size={14} className="text-fg-muted" /> {t("Engineer Mode")}
              </span>
            </MenuCheckItem>
            <MenuCheckItem
              checked={Boolean(modes.architect)}
              hint={t("Plans first")}
              onSelect={() =>
                setModes((was) =>
                  was.architect ? {} : { architect: true, ...(was.auto ? { auto: true } : {}) },
                )
              }
            >
              <span className="flex items-center gap-2">
                <Compass size={14} className="text-fg-muted" /> {t("Architect Mode")}
              </span>
            </MenuCheckItem>
            <MenuSeparator />
            <MenuCheckItem
              checked={Boolean(modes.auto)}
              hint={t("No step limit")}
              onSelect={() =>
                setModes((was) =>
                  was.auto
                    ? { ...was, auto: undefined }
                    : // Needs a mode that builds; with neither on, Engineer builds straight away.
                      { ...(was.architect ? { architect: true } : { engineer: true }), auto: true },
                )
              }
            >
              <span className="flex items-center gap-2">
                <InfinityIcon size={14} className="text-fg-muted" /> {t("Auto Mode")}
              </span>
            </MenuCheckItem>
          </Menu>
          {providers.isSuccess && !noKey && (
            <Suspense fallback={null}>
              <ModelPicker value={model} onChange={setModel} />
            </Suspense>
          )}
          {/* The far right is the mic; once there is something to send, Send takes that place
              and the mic steps left. */}
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {teamId && (
              <IconButton
                variant={recording ? "danger" : "ghost"}
                label={
                  recording
                    ? t("Stop voice recording")
                    : voice.state === "requesting"
                      ? t("Requesting microphone access")
                      : voice.state === "transcribing"
                        ? t("Transcribing voice")
                        : t("Start voice input")
                }
                aria-pressed={recording}
                disabled={start.isPending || listening}
                onClick={
                  recording
                    ? voice.stop
                    : () => {
                        // No key for voice input: say so at once, rather than record and fail.
                        if (readiness.data?.voice.ready === false) setVoiceNotice(true);
                        else void voice.start();
                      }
                }
                className={
                  recording
                    ? "rounded-full !bg-danger/10 !text-danger ring-2 ring-danger/30 motion-safe:animate-pulse"
                    : ""
                }
              >
                {listening ? (
                  <Spinner />
                ) : recording ? (
                  <Square size={12} strokeWidth={2.5} className="fill-current" />
                ) : (
                  <Mic size={16} />
                )}
              </IconButton>
            )}
            {hasContent && (
              <IconButton
                type="submit"
                variant="primary"
                label={t("Start building")}
                disabled={!canSend}
                className="rounded-full motion-safe:animate-[ui-fade-in_120ms_ease-out]"
              >
                {start.isPending ? <Spinner /> : <ArrowUp size={16} strokeWidth={2.25} />}
              </IconButton>
            )}
          </div>
        </div>
      </form>
      {/* Said up front: an app made now could not answer. */}
      {noKey && <NoAiKeyNotice section="build" className="mt-3" />}
      {!noKey && voiceNotice && readiness.data?.voice.ready === false && (
        <NoAiKeyNotice section="voice" className="mt-3" />
      )}
      {(error || voice.error) && (
        <p role="alert" className="mt-2 text-center text-xs text-danger">
          {error ?? voice.error}
        </p>
      )}

      <fieldset className="mt-6 flex flex-wrap justify-center gap-3 border-0 p-0">
        <legend className="sr-only">{t("Kind of app")}</legend>
        {kinds.map((kind) => {
          const active = kind.template === template;
          return (
            <Pressable
              key={kind.template}
              aria-pressed={active}
              onClick={() => {
                setTemplate(kind.template);
                textareaRef.current?.focus();
              }}
              className="group flex w-24 flex-col items-center gap-1.5 text-xs text-fg-secondary"
            >
              <span
                className={`flex size-14 items-center justify-center rounded-xl border transition-colors ${
                  active
                    ? "border-primary bg-primary/10 text-primary"
                    : "border-border-default bg-surface group-hover:border-border-strong group-hover:text-fg"
                }`}
              >
                <kind.icon size={22} strokeWidth={1.75} aria-hidden />
              </span>
              <span className={active ? "font-medium text-fg" : ""}>{kind.label()}</span>
            </Pressable>
          );
        })}
      </fieldset>

      <div className="mt-6 flex flex-wrap items-center justify-center gap-2 text-sm text-fg-secondary">
        <span>{t("or start from")}</span>
        {/* Any Git host: GitHub (picked from the connected account), GitLab, Bitbucket or a
            self-hosted server, by address and token. */}
        <StartFrom
          onClick={onImport}
          icon={
            <span className="flex items-center gap-0.5" aria-hidden>
              <BrandIcon brand="github" size={13} mono />
              <BrandIcon brand="gitlab" size={13} />
              <BrandIcon brand="bitbucket" size={13} />
            </span>
          }
        >
          {t("Import from Git")}
        </StartFrom>
        <StartFrom
          onClick={() => {
            setText((value) => (value.startsWith("/figma") ? value : `/figma ${value}`));
            textareaRef.current?.focus();
          }}
          icon={<BrandIcon brand="figma" size={13} />}
        >
          {"Figma" /* a name: the same in every language */}
        </StartFrom>
        <StartFrom onClick={onBlank} icon={<Layers size={13} aria-hidden />}>
          {t("Blank app")}
        </StartFrom>
      </div>
    </section>
  );
}

function StartFrom({
  onClick,
  icon,
  children,
}: {
  onClick(): void;
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <Pressable
      onClick={onClick}
      className="inline-flex h-8 items-center gap-1.5 rounded-full border border-border-default bg-surface px-3 text-xs font-medium text-fg transition-colors hover:bg-surface-subtle"
    >
      {icon}
      {children}
    </Pressable>
  );
}

/** An attached file: its kind, name and size (lines, for pasted text), and a way to drop it. */
function FileChip({ file, onRemove }: { file: File; onRemove(): void }) {
  const image = file.type.startsWith("image/");
  const [lines, setLines] = useState<number | null>(null);
  useEffect(() => {
    if (image || file.size >= 2_000_000) return;
    let live = true;
    void file.text().then((value) => {
      if (live) setLines(lineCount(value));
    });
    return () => {
      live = false;
    };
  }, [file, image]);
  const size =
    file.size < 1024
      ? `${file.size} B`
      : file.size < 1024 * 1024
        ? `${Math.round(file.size / 1024)} KB`
        : `${(file.size / 1024 / 1024).toFixed(1)} MB`;
  return (
    <li className="flex max-w-60 items-center gap-2 rounded-lg border border-border-default bg-surface-subtle py-1.5 pr-1 pl-2">
      <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-surface text-fg-secondary">
        {image ? <ImageIcon size={14} aria-hidden /> : <FileText size={14} aria-hidden />}
      </span>
      <span className="min-w-0">
        <span className="block truncate text-xs font-medium text-fg" title={file.name}>
          {file.name}
        </span>
        <span className="block text-2xs text-fg-muted">
          {lines !== null ? t("{count} lines", { count: lines }) : size}
        </span>
      </span>
      <IconButton size="sm" label={t("Remove {name}", { name: file.name })} onClick={onRemove}>
        <X size={13} />
      </IconButton>
    </li>
  );
}
