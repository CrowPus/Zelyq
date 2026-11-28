# Agent behaviour

How the agent decides what to do, and how to change it.

## The turn

```
prompt
  └─▶ stream a model response
        ├─ text / thinking deltas → the UI, live
        └─ tool_use blocks?
              ├─ yes → run them concurrently, return every result in one user
              │        message, loop
              └─ no  → files changed since the last check?
                          ├─ yes → run it (see below); found a problem?
                          │           ├─ yes → hand it back, loop
                          │           └─ no  → turn ends
                          └─ no  → turn ends
```

Bounded by `ZELYQ_MAX_TURN_ITERATIONS` (default 50). Hitting the cap ends the turn cleanly rather
than looping forever — a verification round-trip counts against this cap the same as any other tool
call.

## Automatic verification

The system prompt asks the model to verify its own work; nothing forced that until `session.ts`
gained a gate at the one point that matters — the moment the model stops asking for tools. When files
changed since the last check, `AgentSession` runs the project's own `typecheck` script (falling back
to `build`, which the scaffolded template also typechecks through) and, if the preview crashed, reads
its log — the same convention `detectDevCommand` uses for reading a project's actual `package.json`
rather than assuming a command exists. A project with neither script, or that never changed a file,
gets no automatic step at all: it shows up in the transcript as a `verify` tool call only when there
was something to check.

**This is not proof the app renders correctly.** `previewStatus === "running"` is treated as passing,
honestly: Vite recovers from many build errors without exiting, so this catches a dead process and a
type error, not every possible broken render. A full headless-browser check exists in the eval
harness (`apps/agent/evals`) for measuring that; bringing an equivalent check into every live turn is
a larger, slower project, not something this gate does.

A failure is handed back as a user-turn message rather than a tool result, because there is no
`tool_use` id to attach one to — the model's last message had none, which is exactly why the gate
fired.

## The three inputs that shape behaviour

**1. The system prompt** (`apps/agent/src/prompt.ts`) is the biggest lever. It sets: look before you
touch, prefer `edit_file` over `write_file`, verify by running the typecheck and the preview, read
`preview_logs` before guessing, and report what changed rather than narrating.

Change it deliberately. Small wording changes move behaviour more than they look like they should —
try a change against several real prompts before keeping it.

The `<project>` block's `Stack:` line and an optional `<stack_guide>` are **per project**, from the
project's template (066). `template.json` may carry a `stack` one-liner and an `agentSkill`; the
gateway reads them (`ProjectService.stackFor`) and forwards them to the agent, which swaps the
`Stack:` line and force-weaves that skill's body as `<stack_guide>` right after `<skills>` — the
same inject Engineer Mode uses for `senior-software-engineering`. A `vite-react` project declares
neither, so its prompt is byte-identical to before. The Expo template
(`skills/expo-react-native`) is the first user: it's what makes the agent build `View`/`Text`,
not `div`, on a React Native project.

A project can also carry its own instructions. `AGENTS.md` (or `CLAUDE.md` as a fallback) at the
project root is read once by the `/sessions` handler, capped at 8,000 characters, and woven as
`<project_guide>` right after `<stack_guide>` — the project's conventions beat the generic advice,
the mode's discipline beats both. It is read once, byte-stable for the session so it stays inside
the cache breakpoint; an edit to it is picked up on the next session, not mid-session. It is
subordinated in the prompt to `<scope>` and the guardrails, because on the "open an existing
repository" path it comes from a repo the user cloned rather than wrote. `templates/vite-react`
ships one as an example.

**2. The tool descriptions** (`packages/tools`) are prompt text too. `search_files` says it is
"much cheaper than reading files to find something" because otherwise the model reads files it does
not need. When a tool is misused, the description is usually the fix.

**3. Effort** (`ZELYQ_EFFORT`) controls reasoning depth. `high` is the default; `xhigh` is worth it
for complex multi-file work; `low` is for small, well-specified edits. On Claude this maps to
adaptive thinking at that effort; on Gemini to a thinking level, where `xhigh` and `max` both land on
`high` because Gemini has nothing above it.

The same system prompt and tools are used for every provider. If a model behaves noticeably worse,
prefer fixing the prompt or a tool description over branching on the provider — a per-vendor prompt
fork doubles the surface that has to be tuned and tested.

## Modes and specialists

The user-facing guide is [modes.md](./modes.md). Where the behaviour lives:

- **Engineer / Architect Mode** — addenda built into the system prompt
  (`buildEngineerModeAddendum` / `buildArchitectModeAddendum` in
  `prompt.ts`), with structural gates at the tool boundary in
  `session.ts` (`architectModeBlock` for the write scope, and the
  dispatch gate — `readyDeclaredAtTurn` + a later user turn +
  `architecturePackageState`, which requires every package file incl.
  `DESIGN.md` and `build-context.md`, and `backend.md` for a Supabase
  design). There is no scripted interview and no per-turn file cap: the
  Architect decides on its own judgement when the interview is done and
  when the package is complete. The server rejects both modes at once.
- **The Engineer new-file checkpoint** (`NEW_FILE_CHECKPOINT = 6` in
  `session.ts`) has two phases. *Build phase* (the default): after six
  genuinely-new files in one turn, every mutating tool is frozen — the
  model is still inventing scope, so it must stop and summarise. *Finish
  phase*: once a verification tool has run this turn (`view_preview`,
  `start_preview`, `inspect_page`, `typecheck_project`, `lint_project`,
  … — `VERIFICATION_TOOL_NAMES`), `edit_file` and `run_command` on files
  that already exist come back, so a correctly-scoped pass can typecheck,
  preview, and tune what it built in the same turn. A genuinely-new
  `write_file` and `delete_file` stay refused in both phases — that is the
  anti-invented-scope control. A shell command that births new files in
  the finish phase revokes it (scope through the back door).
- **Per-route preview** — `view_preview` and the `browser-qa` tools
  (`inspect_page`, `check_console_errors`, `check_network_failures`,
  `accessibility_audit`, `test_responsive_layout`) take an optional
  `path` (and `view_preview` a `width`/`height`); they navigate to
  `new URL(path, previewUrl)`, so a hash route (`/#/x`) or a real path
  both work. The prompt forbids editing routing to make a screen
  reachable for a screenshot.
- **Using the app** — `drive_preview` runs a short script against the running
  preview in one browser session: click, fill, press, select, check, goto,
  reload, then expect text, visibility or a URL. Each step reports the errors
  the app threw during it; a failed step returns a screenshot, the page's
  controls and its text. The prompt asks for one short script for any flow a
  person performs; the verifier performs each primary action with it.
- **Reference images** — `fetch_reference_image` (built in) searches a
  stock-photo service (`ZELYQ_IMAGE_PROVIDER`: keyless `openverse` by
  default, limited to licenses that allow commercial use and changes, or
  `unsplash`/`pexels` with `ZELYQ_IMAGE_PROVIDER_KEY`), downloads the top
  hit into the project, and returns it so the model confirms the subject
  before captioning it. The agent process fetches through the same guard as
  `capture_reference` (public hosts only), so the project runtime needs no
  curl and no way out.
  No provider or no network ⇒ a labelled SVG placeholder. The prompt
  bans hardcoding a remote photo ID from memory.
- **Generated images** — `generate_image`, `place_generated_image` and
  `list_generated_images`, present **only** when the server mints an
  image bridge token: the project has image generation switched on
  (persisted per project, off by default) and the instance has an image
  provider configured. The tools call the server, which holds the API
  key, applies the same limits Image Studio applies, and records the row
  against the connecting user — so anything the agent generates appears
  in that person's Image Studio library. The model gets a downscaled
  preview back, not the full PNG. Two ceilings apply:
  `ZELYQ_IMAGE_HOURLY_LIMIT` per user (shared with Studio) and
  `ZELYQ_IMAGE_SESSION_LIMIT` per conversation. The prompt draws the
  line against `fetch_reference_image` above: generate original artwork,
  but a real place, person, company or landmark must come from stock —
  a generated Kyoto is not a photograph of Kyoto. See
  [agent integration](./Image-gen/agent-integration.md).
- **Video** — `generate_video`, `place_video`, `place_video_frames` and
  `list_generated_videos`, present only when the project has **video**
  generation switched on. That is a separate permission from images on
  purpose: a clip costs far more than a picture, so one does not imply the
  other. Bounded by `ZELYQ_VIDEO_SESSION_LIMIT` (2 clips per conversation,
  against images' 6) and the per-user hourly cap shared with Video Studio.
  The prompt carries the four-way choice — stock photo for anything real, a
  muted loop for ambient motion, a frame sequence for motion driven by scroll
  position, WebGL for real-time 3D — because picking wrong is either a lie or
  wasted money. `cinematic_pass` uses these to generate its own footage
  instead of stopping to ask for it. See
  [video agent integration](./Video-gen/agent-integration.md).
- **Auto Mode** — `session.autoNextPass(emit)` decides between passes
  (kill switch → stuck detection → three ceilings: `AUTO_MAX_PASSES` /
  `AUTO_MAX_TOKENS` / `AUTO_MAX_WALLCLOCK_MS`). The agent's prompt route
  loops `while (autoNextPass) run("keep going")`, streaming each pass.
- **Dispatched children** — `dispatchBuildTask` runs a bounded
  Engineer-Mode `AgentSession` for a **builder** (one build-plan task,
  lean tool set), the **verifier** (`verify: true` — preview + inspection
  tools, walks the running app, returns a checklist), or one of three
  **specialists** (`SPECIALISTS[kind]` config): the **Designer**
  (`design: true` / `design_pass`), the **DevOps agent** (`ops: true` /
  `ops_pass`), the **Security/QA agent** (`qa: true` / `qa_pass`), or the
  **Cinematic engineer** (`cinematic: true` / `cinematic_pass` — Engineer
  Mode only in practice).
  Each specialist gets its own `*_SYSTEM_PROMPT`, tool set, injected skill
  bodies, and a **structural write allowlist** enforced in the child via
  `SessionOptions.writeAllowlist` (plus `installAllowlist` — empty means no
  `npm install`, and the DevOps agent's `package.json` access is checked
  down to the `scripts` block). Caps 40 turns / 600k tokens / 18 min by
  default, or a per-kind override on `SpecialistConfig`
  (`maxTurns?/maxTokens?/wallclockMs?` — the Cinematic engineer runs
  50 / 800k / 25 min); strong model by default. A child's notable steps are
  forwarded to the parent's stream as `agent.activity` events; the web
  renders them as a labelled sub-thread.
- **Honesty gates** on a specialist pass (the `if (spec)` return branch):
  0 files, or only the owned spec file, or work-with-no-spec-file each
  come back `isError: true` with what actually happened, not a review.
  A turn that hits its iteration cap having edited files runs the
  verification check and leads the fallback with the breakage.
- **The Cinematic engineer's asset gate.** Its write scope
  is client UI + `public/cinematic/**` + the gitignored repo-root
  `cinematic/**` staging + `CINEMATIC.md`; its `run_command` is scoped
  (`SpecialistConfig.cmdDeny` — `ffmpeg`-class work yes, git/network no);
  and `SpecialistConfig.newFileCheckpointExempt` excludes
  `public/cinematic/**` from Engineer Mode's 6-new-file checkpoint so
  `ffmpeg`'s bulk frame output cannot freeze the turn. When the footage is
  not already in `cinematic/<slug>/`, the child writes `SOURCE.md`, a
  `.gitkeep`, and a draft `CINEMATIC.md`, then opens a line of its reply
  with the `ASSETS NEEDED:` marker. The parent detects that (marker + 0
  code files changed — the `cinematic/**` and `public/cinematic/**` trees
  don't count as implementation) and returns a **PAUSED** result:
  `isError: false`, relayed verbatim, no re-verify, `agent.activity` end
  title "Waiting for footage". The user drops the file in and replies
  `go`; the Engineer re-dispatches `cinematic_pass` and the child resumes.
- **Composer `/agent` picks** — the menu's Agents section (`apps/web`
  `lib/specialists.ts`, kept in step with `SPECIALIST_KINDS` by a drift
  test) rides the wire as `prompt.agents`. A pick is a **dispatch**, in
  any mode (064): `AgentSession.grantSpecialistTools` adds that
  specialist's `*_pass` tool to the live tool array — sticky for the
  session and add-only, since on Anthropic the tool block sits ahead of the
  system prompt in the cache prefix and a per-turn add/remove would
  invalidate the breakpoint on every later turn — and `withAgents` then
  weaves an instruction naming the granted tool, forbidding the three
  things the model used to do instead (apply the lens itself, substitute a
  skill, hand-write the specialist's file). A session where nobody types
  `/agent` keeps a byte-identical tool block. The gateway also records the
  pick on the user message row (`messages.mentions`, JSON
  `{ skills, agents, plugins }`, null when empty) purely so the transcript
  shows what was named; `content` stays exactly what was typed.
- **Composer `/clone <url>` pick** (067) — the menu's new Command section
  (`apps/web` `lib/slash-menu.ts` `SLASH_COMMANDS`). Unlike every other `/`
  pick it keeps its text: on send the composer rewrites the draft into a
  `<clone_task>` directive (`lib/clone-command.ts` `buildCloneDirective`)
  and adds `complete-replica-engineering` to `prompt.skills` so its body is
  force-woven — no new wire field, the directive is just message text. A
  `/clone` with no valid URL blocks the send with an inline hint. The recon
  is the agent's **`capture_reference`** tool (`packages/tools`,
  Playwright, runs in the agent process where Chromium already is): it
  crawls same-origin pages, screenshots per width, dumps post-JS DOM +
  element geometry + a resource manifest, downloads assets, and writes it
  all under `clone/<host>/`. Every request — navigation and every
  subresource — routes through `capture-fetch-guard.ts`: scheme/port check,
  DNS-resolve-and-range-check against a private/loopback/link-local/CGNAT
  denylist, per-redirect re-validation, a pinned connect (no DNS rebind),
  and byte/time budgets. There is no operator switch to disable the guard;
  `ZELYQ_CLONE_ENABLED=false` disables the tool itself. `mode: "single"`
  with `diffAgainst` is the build loop's screenshot-diff step.
- **Composer `/figma <link>` pick** (068) — the second Command-section entry.
  Unlike `/clone`, extraction runs **server-side before the turn** (there is a
  secret): the gateway parses the link (`figma-link.ts`), calls
  `FigmaExtractService` — which reaches the Figma REST API only through
  `FigmaConnectionService.withAccessToken`, so the OAuth token is in scope for
  one `fetch` and never touches an env var, a shell, the runtime, or the agent
  — prunes the node tree (`figma-tree-prune.ts`, node-budget capped), renders
  each frame to PNG, downloads image assets, and writes
  `design/<file-key>/{tree,render,assets,tokens.json,styles.json,manifest.json}`.
  The turn then runs a directive pointing at that bundle with
  `complete-replica-engineering` force-woven (its `profiles/figma-design.md` +
  `references/figma-node-tree.md`). Signed Figma URLs are fetched server-side
  and rewritten to local paths — never in a file the agent reads. The connection
  is per-user (`provider_connections` row `provider: "figma"`, `SecretBox` blob);
  `/figma` is hidden unless `ZELYQ_FIGMA_CLIENT_ID`/`_SECRET` are set, and
  `ZELYQ_FIGMA_ENABLED=false` turns it off. The diff loop reuses `/clone`'s
  `capture_reference` (`mode: "single"`, `diffAgainst` a render).
- **Pipeline** (Architect Mode §5): build → verify → DevOps (if the design
  is deployable) → design → re-verify → Security/QA → done. A FAIL /
  NOT DONE / NOT CLEARED from any of them blocks "done". The Cinematic
  engineer is **not** in this pipeline — it pauses for a human, so it is a
  user-triggered Engineer-Mode pass only.
- **Design references** (`apps/agent/src/design-refs.ts`) — `design-md/`
  loads like `skills/` (bundled + `ZELYQ_DESIGN_REFS_DIR`, operator wins).
  A slug+description catalog goes into the Architect's `DESIGN.md` step
  and, since 064, into the **Designer and Cinematic children** as a
  `<design_references>` block ahead of their own prompt — before that, the
  Designer was told to pick from a list no code path ever handed it, so
  every pass fell through to "author from first principles" and the library
  was never read. `use_design_ref(slug)` returns one reference's full body
  (path-guarded, capped on inject) and **lists every available slug in its
  own description**, so the library is reachable in default mode too. The
  default prompt's `<quality>` block names the stock look it must not
  default to (near-black + one indigo-violet gradient, emoji as icons,
  gradient blocks standing in for imagery) and requires a committed type
  and spacing scale, contrast, focus states and every state styled. `design-md/Agent.md` is inlined as `<ui_guidelines>`
  in the Architect and Engineer prompts; its observable MUSTs are a gate
  block in the verifier and Designer checklists and in Engineer Mode's
  auto-verification. `/health` reports the loaded slugs.
- **AI-backed features** — building anything that calls an LLM
  (chatbot, extractor, agent, classifier, generator; not chat-specific).
  `ai-providers/` loads like `design-md/` (bundled + `ZELYQ_AI_PROVIDERS_DIR`);
  its catalog + `Agent.md` render as `<ai_providers>` in the Architect and
  Engineer prompts. `use_ai_provider(slug)` returns one provider's call notes;
  `fetch_provider_docs` pulls the current docs from an allowlist (7-day disk
  cache) or, failing that, tells the model to ask the user to paste the
  snippet. The key never touches the browser: it is stored in an
  `ai_credentials` Supabase table (RLS on, no client `select`) and read only
  by an Edge Function with `service_role`; the model call runs in an Edge
  Function the design names for the task, plus a fixed `save-credential`
  function that test-calls a pasted key. `supabase_deploy_function` deploys
  them via the Management API, with a manual `supabase functions deploy`
  fallback. The Architect writes `architecture/ai.md` and adds the table +
  functions to `backend.md`; `architecturePackageState` refuses dispatch if
  the design names a provider but `ai.md` is missing or a stub. DoD adds: one
  real model round-trip in the preview, model id validated, no key string
  anywhere committed. `/health` reports `aiProviders` + `aiIntegrationRules`.

## Why tool errors are not exceptions

Every failure inside `executeTool` comes back as `{ isError: true, output }`. A file that does not
exist, an ambiguous edit, a command that exits non-zero — the model reads the message and adapts.
Throwing would end the turn and lose the recovery the model is good at.

The corollary: **error messages are prompts.** Compare

> `No match in src/App.tsx. The text to replace was not found exactly — check whitespace and
> indentation, and read the file again if needed.`

with `Error: no match`. The first tells the model what to do next.

## Guardrails

- `run_command` refuses commands that never return (`npm run dev`, `tail -f`, watchers) and points
  at `start_preview` instead. Without this the turn hangs until the timeout.
- `edit_file` refuses ambiguous matches rather than replacing the first one.
- Every path is confined to the project root by the runtime, not by the tool.
- Tool output is truncated head-and-tail with a note, so one large file cannot eat the context.
- Zelyq's own pipelines and deploys (`zelyq_platform`, `save_pipeline`, `run_pipeline`,
  `pipeline_run`, `deployed_app`) ride the session's preview grant to `/api/internal/platform/*`
  (`services/agent-platform.ts`). They act as the person in the chat, with their current role, only
  on pipelines whose `source:` is this app; nothing there approves, rolls back, promotes, adds a
  trigger or changes an environment. The `<shipping>` block in the prompt appears only when these
  tools do.
- The services the team connected with a click (`connected_services`, `github_read`, `git_status`,
  `git_push`, `git_open_pull_request`, `git_connect_repository`, `figma_design`) ride the same grant
  to `/api/internal/connections/*` (`services/connected-services.ts`). The server makes every GitHub,
  Supabase and Figma call with the connection it keeps; no token reaches the agent, the runtime or
  the project. Looking needs viewer; pushing, opening a pull request, giving the app a repository and
  pulling a Figma frame need editor, and each is recorded under the person with `via: "agent"`. The
  `<connected_services>` block appears only when these tools do. Ops has the same through its gate
  (`connected_services`, `github_read`, `supabase_status`, `push_app`, `open_pull_request`), only for
  apps given to it.

## Caching

Two cache breakpoints on Anthropic: one on the system block (prompt + tool list, stable across a
session), and — via `withConversationCacheBreakpoint` in `providers/anthropic.ts` — a rolling pair
on the last two message boundaries, so the growing conversation prefix is re-read from cache on
every step rather than re-charged in full. If you make the system prompt dynamic — injecting a
timestamp, a turn counter, a budget figure — you invalidate all of it on every request. Surface
budget in a *message*, never in the system prompt.

The `usage` event carries `cacheReadTokens` / `cacheCreationTokens` when the provider reports them
(`TokenUsage` in `providers/types.ts`). `tokensIn` on Anthropic and OpenAI is the **uncached
remainder** — true prompt size is `tokensIn + cacheReadTokens + cacheCreationTokens`, and the
cached fraction is `cacheReadTokens / (that total)`. A working cache makes `tokensIn` drop ~90%
while the real request is unchanged; check the cache fields, not `tokensIn`, when costs look wrong.

## Adding a tool

1. Define it in `packages/tools/src/` with `defineTool` — Zod schema, description written for the
   model.
2. Add it to `ALL_TOOLS` in `packages/tools/src/index.ts`. Navigation tools before mutating ones.
3. Add a test. `test/tools.test.ts` already checks that every tool has a valid definition and a real
   description.

The tool receives a `ToolContext` and nothing else. If it needs something not on that context, add
it there rather than importing a global — that constraint is what keeps tools testable and the
runtime swappable.

Want to add a tool without touching the Zelyq checkout at all — your own script, kept in your own
deployment? See [plugins.md](./plugins.md); it's the same `ToolContext`, loaded from a directory you
name instead of a file in this repo.

Want to teach the agent something without adding a tool at all — how to do one kind of task well,
not a new capability? See [skills.md](./skills.md). A skill is instructions, not code: cheap in
context until the agent actually asks for one, and loaded the same way a plugin is — a directory you
name, read once at boot.
