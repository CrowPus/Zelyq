# Configuration

Everything is environment variables. Copy `.env.example` to `.env` for local development; in
production set them however your platform prefers. Unset values fall back to the defaults below.

## Two ways to configure

Everything below can be set as an environment variable **or**, for most of it, in **Settings** inside
the app — so an instance can be run by someone who never opens a terminal.

Precedence is fixed and one-directional:

```
environment  >  settings screen  >  built-in default
```

**API keys are the exception: they are never read from the environment.** Every key field in Settings
is typed there or taken from [Vault](./vault.md). If a key variable is set in the environment the
first time Zelyq starts on this version, it is copied into Settings once (the server log names it)
and the environment is not read for it again, so a key cleared in Settings stays cleared. The key
variables in the tables below are what that first copy reads.

An operator who sets a variable expects it to hold, so a value in the environment cannot be
overridden from the UI. Those fields appear in Settings as read-only, labelled with the variable
that supplies them, and trying to write one returns an error rather than storing a value that would
have no effect. To manage something from the UI, remove it from the environment.

Settings are instance-wide and only an **instance administrator** can see or change them — that is
the first account created, separate from team roles. API keys entered there are encrypted with
AES-256-GCM before storage and are never sent back to the browser; the screen shows only whether one
is set and its last four characters.

Most settings apply immediately. Those that do not are marked `restart` in the UI.

| Variable | Default | Notes |
| --- | --- | --- |
| `ZELYQ_SECRET_KEY` | generated | 32 bytes, base64 or 64 hex characters, used to encrypt stored API keys. Generated at `data/secret.key` with owner-only permissions when unset. |
| `ZELYQ_SECRET_KEY_FILE` | `<data dir>/secret.key` | Where the generated key is kept. |

Each process loads the repository's `.env` at startup, found by walking up from wherever it was
launched — so it works whether you run `pnpm dev` from the root or a single app from its own
directory. **A real environment variable always wins over the file**, which is what deployments
expect. Values are read once at startup: after editing `.env`, restart.

## Model

| Variable | Default | Notes |
| --- | --- | --- |
| `ZELYQ_PROVIDER` | `anthropic` | `anthropic`, `google`, `openai`, `deepseek`, `mistral`, `xai`, `groq`, `openrouter`, or `custom`. |
| `ANTHROPIC_API_KEY` | — | Required when the provider is `anthropic`. |
| `ANTHROPIC_WORKSPACE_ID` | — | Only for an identity-linked (workspace-scoped) Claude key — the Messages API 400s such a key without it. Sent as the `anthropic-workspace-id` header. Leave unset for an ordinary key. |
| `GEMINI_API_KEY` | — | Required when the provider is `google`. `GOOGLE_API_KEY` is accepted as a fallback. |
| `OPENAI_API_KEY` | — | Required when the provider is `openai`. |
| `DEEPSEEK_API_KEY` | — | Required when the provider is `deepseek`. |
| `MISTRAL_API_KEY` | — | Required when the provider is `mistral`. |
| `XAI_API_KEY` | — | Required when the provider is `xai`. |
| `GROQ_API_KEY` | — | Required when the provider is `groq`. |
| `OPENROUTER_API_KEY` | — | Required when the provider is `openrouter`. |
| `ZELYQ_MODEL_BASE_URL` | provider default | Overrides the endpoint for any OpenAI-dialect provider. Required for `custom`. |
| `ZELYQ_MODEL_API_KEY` | — | Key for a `custom` endpoint. Optional — most self-hosted servers have none. |
| `ZELYQ_MODEL` | provider default | Overrides the model. Required for `custom`, which has no default. |
| `ZELYQ_EFFORT` | `high` | `low`, `medium`, `high`, `xhigh`, or `max`. Controls reasoning depth and token spend. |

## Voice input

The microphone in the chat composer records locally until the user stops it, then sends the
finished recording to the server for transcription. The audio is transient: Zelyq returns the text
to the draft and does not store the recording as a prompt attachment or send the draft
automatically.

| Variable | Default | Notes |
| --- | --- | --- |
| `ZELYQ_SPEECH_PROVIDER` | `openai` | Speech-to-text provider. `openai` is implemented today; the setting and server adapter boundary allow additional providers later. |
| `ZELYQ_SPEECH_MODEL` | `whisper-1` | Model sent to the speech provider. It remains free text in Settings so a supported replacement does not require a Zelyq release. |

OpenAI voice input uses `OPENAI_API_KEY` above even when the chat itself uses Claude, Gemini, or
another provider. A Codex/ChatGPT subscription session is not an API key for OpenAI's audio
transcription endpoint. Browser recordings are limited to two minutes client-side and 10MB
server-side. Microphone access requires a secure browser context (`https` or localhost).

### Providers

| Provider | Default model | Endpoint | Key from |
| --- | --- | --- | --- |
| `anthropic` | `claude-opus-5` | vendor | <https://console.anthropic.com/settings/keys> |
| `google` | `gemini-2.5-pro` | vendor | <https://aistudio.google.com/apikey> |
| `openai` | `gpt-5.2` | `https://api.openai.com/v1` | <https://platform.openai.com/api-keys> |
| `deepseek` | `deepseek-v4-flash` | `https://api.deepseek.com/v1` | <https://platform.deepseek.com/api_keys> |
| `mistral` | `mistral-large-latest` | `https://api.mistral.ai/v1` | <https://console.mistral.ai/api-keys> |
| `xai` | `grok-4.6` | `https://api.x.ai/v1` | <https://console.x.ai> |
| `openrouter` | `anthropic/claude-sonnet-4.6` | `https://openrouter.ai/api/v1` | <https://openrouter.ai/keys> |
| `groq` | `llama-3.3-70b-versatile` | `https://api.groq.com/openai/v1` | <https://console.groq.com/keys> |
| `custom` | none — set `ZELYQ_MODEL` | you supply it | usually none |

Only `custom` has no default model — the endpoint's catalogue is the operator's own, and guessing a
name produces a 404 that reads like a Zelyq bug. The other defaults were verified live (`openai`,
`google`) or against the vendor's own 2026 docs; Groq rotates its IDs often, so treat its default as
a starting point. `model` is always free text, so a newer name can be typed in Settings the day it
ships.

Only the selected provider's key is needed. `GET /api/health` reports the active provider and
model, and the agent's `GET /providers` lists every provider with a `configured` flag saying whether
a usable key is present.

Reasoning is on for Claude and Gemini, with summaries streamed to the UI: Claude uses adaptive
thinking at the configured effort, Gemini uses thinking levels. Gemini has no level above `high`, so
`xhigh` and `max` both map onto it. The OpenAI dialect has three levels, so `xhigh` and `max` map
onto `high` there too; a `custom` endpoint is not sent a reasoning setting at all, because a server
that rejects unknown fields would fail every turn.

### Using a subscription instead of an API key

If Claude Code or Codex is already signed in on the machine Zelyq's server runs on, Settings offers
"Use this instead" next to that provider's key field — reads the CLI's own already-consented session
and uses it in place of a metered key, so a Claude Pro/Max or ChatGPT Plus/Pro subscription someone
already pays for is what Zelyq uses too. This is never a login Zelyq performs itself, only reading
a token the CLI's own official app already
stored, with an explicit click before it's ever used.

Claude's path uses the same public Messages API a key would, just a different header — proven
against a real account. Codex's is materially less certain: a ChatGPT-signed-in Codex session only
works against a private endpoint OpenAI has never published for outside use, so this is built from
public research into real working third-party integrations, not confirmed first-hand. Settings says
so plainly next to the button, not just here.

Picking "Use this instead" also switches the active provider to the one just connected, and pasting
a real key afterward switches back — the two never disagree silently.

### Keeping your code on your own network

`custom` is the reason this section exists. It is not a vendor — it is any endpoint speaking the
OpenAI chat-completions dialect at an address you choose, which means the model can be one you run
yourself and **your project's contents never leave your network.**

```bash
ZELYQ_PROVIDER=custom
ZELYQ_MODEL_BASE_URL=http://localhost:11434/v1   # Ollama
ZELYQ_MODEL=qwen3-coder:30b                      # exactly as your server reports it
# no key needed
```

The address can be written as the root, as `/v1`, or as the full `/v1/chat/completions` path —
whatever your server's own documentation shows you. All three work.

**Plaintext `http://` is refused unless the address is on this machine.** Everything the agent reads
— file contents, command output — crosses that connection, so an unencrypted hop to another host
would defeat the point of running the model yourself. Use `https` for anything not on `localhost`.

Two runtimes are tested against: **Ollama** and **vLLM**. "OpenAI-compatible" is a family of
dialects rather than a standard, and others may work without being verified here — if one does not,
the failure is reported with the server's own error text rather than a generic one.

A smaller local model is usually **materially worse at agentic tool use** than a frontier hosted
model. That is a real trade, not a detail: see the eval numbers before deciding, and treat this as
the option you take when the code genuinely may not leave.

### Switching provider

```bash
ZELYQ_PROVIDER=google
GEMINI_API_KEY=...
# ZELYQ_MODEL left unset -> gemini-3.7-flash
```

Restart the agent. Existing projects keep working — the provider is recorded per session, so
conversations started on one model stay labelled with it.

## Processes

| Variable | Default | Notes |
| --- | --- | --- |
| `ZELYQ_SERVER_HOST` | `127.0.0.1` | Use `0.0.0.0` in a container. |
| `ZELYQ_SERVER_PORT` | `8787` | |
| `ZELYQ_AGENT_HOST` | `127.0.0.1` | |
| `ZELYQ_AGENT_PORT` | `8788` | |
| `ZELYQ_AGENT_URL` | `http://127.0.0.1:8788` | How the server reaches the agent. |
| `ZELYQ_WEB_HOST` | `127.0.0.1` | Bind address of the web dev server. Set `0.0.0.0` to reach it from another machine. |
| `ZELYQ_CORS_ORIGIN` | `http://localhost:5173` | Comma-separated origins. |
| `ZELYQ_TRUST_PROXY` | off | Believe `X-Forwarded-*`. Set it when Zelyq runs behind a reverse proxy or load balancer: `true` for the usual single proxy, a number for that many hops, or a comma-separated list of proxy addresses/subnets to trust. It is what makes the session cookie `Secure` on an HTTPS deployment (the cookie follows the scheme of the request the server sees) and what makes logged client IPs the real ones. Leave it off when Zelyq is exposed directly — otherwise any caller can claim any address or scheme by sending a header. |
| `LOG_LEVEL` | `info` | `trace`…`silent`. Pretty-printed unless `NODE_ENV=production`. |
| `NODE_ENV` | `development` | `production` enables JSON logs and static file serving. |

## Accounts

| Variable | Default | Notes |
| --- | --- | --- |
| `ZELYQ_ALLOW_REGISTRATION` | `true` | Whether people may sign themselves up. The first account is always allowed regardless, and becomes the owner. Set `false` on anything internet-reachable and add people through the team screen. |
| `ZELYQ_SESSION_TTL_DAYS` | `30` | How long a sign-in lasts. Sessions are extended on use and can be ended by signing out. |

### Single sign-on (OIDC)

OIDC is disabled unless all four variables below are set. Zelyq uses authorization code flow with
PKCE, discovers the provider from its issuer, and links identities by the provider's immutable
`iss` + `sub` pair. A claim is only ever acted on when the provider returns `email_verified: true` —
whether that means linking to an account that already uses the claimed email, or creating a new
one; email alone is never treated as an identity, and an unverified claim is refused outright
either way. Register the exact callback URL with the provider, and use HTTPS outside local
development.

| Variable | Default | Notes |
| --- | --- | --- |
| `ZELYQ_OIDC_ISSUER` | — | Provider issuer, for example `https://login.example.com`. Discovery reads `/.well-known/openid-configuration`. |
| `ZELYQ_OIDC_CLIENT_ID` | — | Public client identifier. |
| `ZELYQ_OIDC_CLIENT_SECRET` | — | Confidential client secret; keep it in the server environment. |
| `ZELYQ_OIDC_REDIRECT_URI` | — | Exact registered callback, for example `https://zelyq.example.com/api/auth/oidc/callback`. |

The session cookie is marked `Secure` automatically when the request arrives over HTTPS, and not when
it does not — so sign-in still works on a plain-HTTP instance without silently sending the cookie in
the clear where TLS is available.

### Managed mode (an outside account service)

The whole picture (setting a server up, what the service does day to day) is in
[managed mode](managed-mode.md); this section is the settings.

A server can be connected to an outside account service that owns sign-up, sign-in, profile and
billing for its people: a hosted offering, or a company's own portal. With nothing set, a server is
self-hosted and nothing below applies.

Set `ZELYQ_ACCOUNTS_URL`, and point the four OIDC variables above at the same service (the server
refuses to start without them). Then:

- Opening the server signed out goes **straight to the service**; someone already signed in there
  comes back signed in here without typing anything, on the page they were going to (a shared link
  or an invitation). After a failed attempt the sign-in screen shows one button, "Continue with
  *name*", and "Create one at *name*", instead of going round again.
- People of the service have **no password here**: sign-up, password, email changes, password
  reset and deleting the account are refused in plain words ("Change your password at *name*.").
  A display name can still be changed here.
- **Signing out** ends the session here and then sends the browser to the service's `/signout`,
  so the next person at that computer is not let straight back in.
- **Invitations:** someone invited by email signs in (or signs up) with the service and comes back
  to the invitation to accept it.
- People the service vouches for (verified email) get an account and a team on first sign-in, even
  with `ZELYQ_ALLOW_REGISTRATION=false`: that setting is about this server's own form.
- The server is still set up by its own administrator first, on the set-up form. Until then nobody
  can sign in through the service, so its first visitor can never become the server's owner. The
  administrators keep their password sign-in at `/signin?local=1`, so they can reach the server
  even when the service is down.
- **Account** shows name and email, and links to the service to change them, the password, or to
  delete the account. A team's **Usage and plan** always shows the plan; its owner gets
  **Change plan**, which goes to the service.

| Variable | Default | Notes |
| --- | --- | --- |
| `ZELYQ_ACCOUNTS_URL` | — | The account service's address, for example `https://accounts.example.com`. `https://` only (`http://` for localhost). Empty = self-hosted. |
| `ZELYQ_ACCOUNTS_NAME` | the address's host | Shown on buttons: "Continue with *name*". |
| `ZELYQ_LOCAL_SIGNIN` | off | Managed only. `on` lets the server's own administrators sign in here with a password (`/signin?local=1`). Off by default: a managed server is run from the admin, so there is no password here to guess, and its server-wide settings, plans, keys and server Vault are read-only for every session (they change through the admin API). Make admin keys with `pnpm --filter @zelyq/server admin-key create`. |

The service's pages are reached by fixed paths on that address, so any service can implement them:

| Page | Path |
| --- | --- |
| Create an account | `/signup?return_to=<this server>` |
| The person's account | `/account` |
| Change a team's plan | `/billing?team=<team id>` |
| After a plan limit | `/upgrade?team=<team id>&limit=<limit>` |
| Sign out there too | `/signout?return_to=<this server>` |

`GET /api/auth/status` says which mode a server is in (`mode`, `accounts`, `signIn`); the browser
shows only what it says.

The account service manages this server through the [admin API](admin-api.md), with a key made in
**Server settings → API keys**.

### Supabase integration

A team can connect a Supabase account so a project's preview points at a real backend. The
Management credential (OAuth token or Personal Access Token) is encrypted with the same key as
model API keys and is used **only** by the server: it never reaches a generated project, the agent,
or a preview process, which receive just the project URL and the public publishable key. OAuth is
offered only when a client id **and** secret are set; otherwise teams paste a PAT (which carries
full account access — the UI says so). Connect and manage it from **Settings**, alongside the
model API keys; the **instance administrator** is required for every connect, link, provision, or
delete. Linking a resource to one project needs only project-editor rights.

| Variable | Default | Notes |
| --- | --- | --- |
| `ZELYQ_SUPABASE_OAUTH_CLIENT_ID` | — | Supabase OAuth app client id. With the secret, enables "Connect with Supabase". |
| `ZELYQ_SUPABASE_OAUTH_CLIENT_SECRET` | — | Confidential client secret; server environment only. |
| `ZELYQ_SUPABASE_OAUTH_REDIRECT_URL` | `<ZELYQ_PUBLIC_URL>/api/integrations/supabase/oauth/callback` | Must match the value registered with the OAuth app. |

## Storage

| Variable | Default | Notes |
| --- | --- | --- |
| `DATABASE_URL` | `file:./data/zelyq.db` | SQLite file, `libsql://…`, or `postgres://…`. Dialect is detected from the scheme. |
| `ZELYQ_WORKSPACE_DIR` | `./workspace` | Where project files live in local mode. |
| `ZELYQ_TEMPLATES_DIR` | `<repo>/templates` | Where starter templates are read from. |
| `ZELYQ_WEB_DIR` | `apps/web/dist` in production | Built UI to serve. Unset in development. |
| `ZELYQ_ATTACHMENTS_DIR` | `<data dir>/attachments` | Where uploaded prompt attachments live — beside the database, never inside a project's own workspace. See [attachments.md](./attachments.md) for why. |

Apps nobody has opened for a while can sleep in an S3-compatible bucket or another folder instead of on this disk (off by default): see [storage.md](./storage.md).

Migrations run automatically when the server boots.

## Execution

| Variable | Default | Notes |
| --- | --- | --- |
| `ZELYQ_RUNTIME` | `local` | `local`, `container`, or `remote`. See [self-hosting.md](./self-hosting.md). |
| `ZELYQ_RUNTIME_URL` | — | Required when `ZELYQ_RUNTIME=remote`. |
| `ZELYQ_RUNTIME_TOKEN` | — | Bearer token for the runtime host. |
| `ZELYQ_CONTAINER_IMAGE` | `zelyq/sandbox:node24-python311-2` (built on first use) | Image agent commands run in, for `container`. The default is `node:24-bookworm-slim` (the Node major is `NODE_MAJOR` in `packages/core/src/project-runtime.ts`) plus git, curl, ca-certificates and ssh — see `docker/sandbox.Dockerfile`. Any image you name here must contain git, or per-turn commits and pushes cannot work. |
| `ZELYQ_CONTAINER_MEMORY` | `2g` | Memory ceiling per project container. |
| `ZELYQ_PREVIEW_DATABASE_MEMORY` | `256m` | Memory ceiling for a project's own PostgreSQL, for a stack that has one. See [stacks](stacks.md). |
| `ZELYQ_CONTAINER_CPUS` | `2` | CPU ceiling per project container. |
| `ZELYQ_CONTAINER_ENGINE` | `docker` | The engine binary. `podman` works as a drop-in. |
| `ZELYQ_PREVIEWS_SURVIVE_RESTART` | `false` | `true` leaves project containers and their previews running when Zelyq stops, and the next start picks them up, so a deploy or restart does not take everyone's preview down. Off, closing Zelyq stops them, which suits one person's machine. A preview on an older sandbox image keeps running and moves to the new image the next time it stops or restarts. |
| `ZELYQ_CONTAINER_BLOCK_METADATA` | `true` | Set `false` to disable blocking the cloud metadata endpoint. See below. |
| `ZELYQ_CONTAINER_EGRESS_ALLOWLIST` | — | Comma-separated hostnames; unset means egress is unfiltered. See below. |
| `ZELYQ_CONTAINER_RUNTIME` | Docker's default | The runtime for team containers (apps, agent commands, pipeline runs and services). A managed server requires gVisor: `runsc`. See [strict-sandbox.md](./strict-sandbox.md). |
| `ZELYQ_STRICT_SANDBOX` | off; always on when managed | Team code behind a firewall that blocks this server and private networks, plugins only from the signed registry, no pipelines on the server itself. See [strict-sandbox.md](./strict-sandbox.md). |
| `ZELYQ_SANDBOX_DNS` | `1.1.1.1,8.8.8.8` | Name servers for gVisor containers, which cannot use Docker's own. |
| `ZELYQ_EXEC_TIMEOUT_MS` | `120000` | Hard ceiling on one agent shell command. |
| `ZELYQ_SHUTDOWN_DRAIN_SECONDS` | `0` | When the server is stopped with SIGTERM (a deploy), pipeline runs already going get this long to finish first; nothing new starts meanwhile and the app keeps answering. Queued runs start in the next process. 0 stops at once; Ctrl+C never waits. Give the container a stop timeout a little longer than this (compose `stop_grace_period`). A run that deploys this same server cannot finish while it waits, so it ends at the time limit. |
| `ZELYQ_PREVIEW_PORT_MIN` | `4300` | Start of the preview port range. |
| `ZELYQ_PREVIEW_PORT_MAX` | `4399` | End of the range — this many concurrent previews. |
| `ZELYQ_PREVIEW_IDLE_MINUTES` | `0` | Stop a preview with no visit, no edit and no AI work for this many minutes, so its memory goes back to the server. Opening its address starts it again by itself (only a preview stopped this way; one its person stopped stays stopped). An app open in an editor counts as in use. Visits are seen only on previews served by name (a preview domain); with previews served by port, leave this at 0. 0: never. Also in Settings → Runtime. |
| `ZELYQ_PREVIEW_HOST` | `127.0.0.1` | Decides whether project dev servers bind `127.0.0.1` or all interfaces — set it to anything other than loopback on a VM or remote host, or previews are not reachable from outside the machine at all. The web UI figures out the address it displays and loads a preview at from the browser's own location, not from this variable, so you no longer need to get the exact value right for previews to load — only the loopback-or-not choice, for whether they're reachable at all. Non-browser callers of the API (a script, `curl`) still get this value in the `url` field. |
| `ZELYQ_PREVIEW_DOMAIN` | — | Serve every preview at its own name under this domain (`shop-a1b2c3.zelyq.app`), no port opened. Seeds Settings → Preview → Preview domain, which wins once saved and applies without a restart. See [previews.md](./previews.md). |
| `ZELYQ_PREVIEW_URL_TEMPLATE` | — | Optional. A template with a `{port}` placeholder (e.g. `https://p{port}.preview.example.com`). When set, preview URLs are built from it instead of `http://<host>:<port>` — for a deployment that reverse-proxies each preview over one HTTPS origin rather than exposing the `4300-4399` range. It applies to all three runtimes, including `remote`, where it is read on the side that serves the browser rather than on the runtime host, so a host operator has no second copy to keep in step. Needs a wildcard DNS record, a wildcard TLS cert, and an nginx vhost that maps the subdomain back to `127.0.0.1:<port>`. See [self-hosting.md](./self-hosting.md#4-previews-behind-the-proxy). |
| `ZELYQ_MAX_TURN_ITERATIONS` | `200` | Model round-trips per turn before the loop stops. Raises the ceiling on long builds; also raises the worst-case cost. |
| `ZELYQ_PLUGIN_DIR` | — | A local directory of extra tools for the agent, loaded once at boot. See [plugins.md](./plugins.md). |
| `ZELYQ_SKILLS_DIR` | — | A local directory of extra skills — packaged instructions for a specific kind of task, loaded once at boot. See [skills.md](./skills.md). |
| `ZELYQ_DESIGN_REFS_DIR` | — | A local directory of design references — one subdirectory per reference, each with a `DESIGN.md` (a real product's design language: tokens + prose), plus an optional `Agent.md` UI-craft checklist. The Architect picks the closest one to base a project's `DESIGN.md` on. Merged over the bundled `design-md/` (this dir wins on a slug collision), loaded once at boot. |
| `ZELYQ_AI_PROVIDERS_DIR` | — | A local directory of LLM-provider integration notes — one subdirectory per provider, each with a `PROVIDER.md` (npm package, call shape, key name, docs URL), plus an optional `Agent.md` of integration rules. Used when a build wires a model-backed feature. Merged over the bundled `ai-providers/` (this dir wins on a slug collision), loaded once at boot. |
| `ZELYQ_DOC_CACHE_DIR` | `<tmp>/zelyq-doc-cache` | Where `fetch_provider_docs` caches fetched documentation pages (7-day TTL). A non-writable path just disables the cache. |
| `ZELYQ_IMAGE_PROVIDER` | `openverse` | Stock-photo service for `fetch_reference_image`: `openverse` (keyless, Creative-Commons, commercial-use licenses only), `unsplash`, or `pexels`. `unsplash`/`pexels` need `ZELYQ_IMAGE_PROVIDER_KEY`. With no provider reachable the tool writes a labelled placeholder instead of guessing. |
| `ZELYQ_IMAGE_PROVIDER_KEY` | — | API key for `ZELYQ_IMAGE_PROVIDER` when it is `unsplash` (its "Access Key") or `pexels`. Sent only to the provider's search API, never logged. The agent process makes these requests itself, so `ZELYQ_CONTAINER_EGRESS_ALLOWLIST` does not need the provider's hosts. |
| `ZELYQ_IMAGE_GENERATION_PROVIDER` | `openai` | Which provider Image Studio generates with: `openai`, `google`, or `xai`. Deliberately separate from `ZELYQ_IMAGE_PROVIDER` above, which is stock-photo *retrieval* — these are different jobs and different accounts. |
| `ZELYQ_IMAGE_API_KEY` | — | OpenAI API key with image-model access, for Image Studio. Billed to this key; a chat subscription does not cover it. Stored encrypted when set in Settings instead. |
| `ZELYQ_IMAGE_MODEL` | `gpt-image-2` | The OpenAI image model. |
| `ZELYQ_IMAGE_GOOGLE_API_KEY` / `ZELYQ_IMAGE_GOOGLE_MODEL` | — / `gemini-3.1-flash-image` | The same for Google (Nano Banana). Supports reference images. |
| `ZELYQ_IMAGE_XAI_API_KEY` / `ZELYQ_IMAGE_XAI_MODEL` | — / `grok-imagine-image-2.0` | The same for xAI. Prompt-only: this version has no confirmed reference-image contract for xAI, so references are rejected at submit. |
| `ZELYQ_IMAGE_ASSETS_DIR` | `images/` beside the database | Where generated images and their reference uploads are written. Private authenticated files, not public static assets. Back it up **with** the database and the encryption key; every API replica sharing a database must share this directory. |
| `ZELYQ_IMAGE_HOURLY_LIMIT` | `30` | Images one user may request per hour, counting Image Studio and the build agent together. This is the spending limit — each image is billed to the key above. |
| `ZELYQ_IMAGE_SESSION_LIMIT` | `6` | Images the build agent may generate in one conversation. Bounds a retry loop, or an instruction hidden in a cloned repository, so it cannot spend an hour's budget in a single turn. Agent generation is also **off per project** until someone turns it on. |
| `ZELYQ_VIDEO_GENERATION_PROVIDER` | `google` | Which provider Video Studio generates with: `google` (Veo) or `xai` (Grok Imagine). Separate from the image settings above — video is a different model, a different credential and a very different price per call. |
| `ZELYQ_VIDEO_GOOGLE_API_KEY` / `ZELYQ_VIDEO_GOOGLE_MODEL` | — / `veo-3.1-generate-preview` | Google video credential and model. There is no fallback to the image key: a video credential must be set explicitly, because it spends far more per request. |
| `ZELYQ_VIDEO_XAI_API_KEY` / `ZELYQ_VIDEO_XAI_MODEL` | — / first catalogued model | The same for xAI. |
| `ZELYQ_VIDEO_ASSETS_DIR` | `videos/` beside the database | Where generated clips and their starting images are written. Private authenticated files, streamed with range support — never a public static directory. Back it up **with** the database and the encryption key; API replicas sharing a database must share it. Budget for it: a clip is capped at 200 MiB and a user's library at 5 GiB. |
| `ZELYQ_VIDEO_HOURLY_LIMIT` | `5` | Clips one user may submit per rolling hour, counting requests whose outcome was never confirmed — because those may still have been charged. This is the spending limit. |
| `ZELYQ_VIDEO_CONCURRENCY` | `2` | Outstanding provider jobs across the instance (1–10). Deliberately separate from image capacity, so a slow video cannot occupy an image slot. |
| `ZELYQ_VIDEO_SESSION_LIMIT` | `2` | Clips the build agent may generate in one conversation. Far lower than the image equivalent because a clip costs much more; a hero needs one, not six. Agent video is additionally **off per project** until switched on, and that permission is separate from the image one. |
| `ZELYQ_SKILLS_UPLOAD_DIR` | `<data dir>/skills` | Where a skill uploaded through Settings is written. Resolved independently by the server and the agent — must be the same directory for both, same requirement `ZELYQ_WORKSPACE_DIR` already has. See [skills.md](./skills.md). |
| `ZELYQ_PIPELINES_DIR` | `<data dir>/pipelines` | Pipeline artifacts, and the run folders of the local runner when it runs on the server itself. Back it up with the database if you keep artifacts. |
| `ZELYQ_PUBLIC_URL` | — | The address people open Zelyq at. Used for webhook URLs shown in Pipelines → Triggers, for links in run notifications, and for iPhone install links; without it the browser's own address is shown. |
| `ZELYQ_CLONE_ENABLED` | `true` | Set `false` to disable `/clone`: the `capture_reference` tool then refuses with a message the agent relays. The SSRF guard on `capture_reference` (private/loopback/link-local address denylist, per-redirect re-validation, pinned connect, port and byte/time limits) is always on and has no switch. |
| `ZELYQ_GITHUB_APP_ID` / `_SLUG` / `_CLIENT_ID` / `_CLIENT_SECRET` / `_PRIVATE_KEY` / `_WEBHOOK_SECRET` | — | The server's GitHub App, given through the environment (Zelyq Cloud, managed servers). Win over an app created in Server settings → Integrations. The private key may carry its line breaks as `\n`. See [GitHub](./github.md). |
| `ZELYQ_GITHUB_OAUTH_CLIENT_ID` / `_CLIENT_SECRET` / `_REDIRECT_URL` | — / — / `<ZELYQ_PUBLIC_URL>/api/integrations/github/callback` | Reuse a GitHub OAuth App (the sign-in one on Zelyq Cloud) for Connect GitHub: all of a person's repositories, webhooks added by Zelyq. The return address must sit under the OAuth App's callback URL. A GitHub App wins when both are set. See [GitHub](./github.md). |
| `ZELYQ_FIGMA_CLIENT_ID` / `ZELYQ_FIGMA_CLIENT_SECRET` | — | A Figma OAuth app registration (create one at figma.com → Settings → Account → OAuth apps). Both set ⇒ the composer offers `/figma <link>` and Settings shows a per-user "Connect Figma" card. The user's token is `SecretBox`-encrypted at rest and used only in-process by `FigmaConnectionService` — it never reaches an env var, a shell, the runtime, or the agent (proposal 068). |
| `ZELYQ_FIGMA_REDIRECT_URL` | `<ZELYQ_PUBLIC_URL>/api/integrations/figma/oauth/callback` | The OAuth redirect URL registered on the Figma app. |
| `ZELYQ_FIGMA_ENABLED` | `true` | Set `false` to hide `/figma` and refuse extraction even when a Figma app is configured. |

### Running agent commands and the preview in a container

`ZELYQ_RUNTIME=container` is `local` with one difference: **agent shell commands
and the dev server preview run inside a container, one per project**, instead
of as the user running Zelyq.

```env
ZELYQ_RUNTIME=container
```

Nothing else changes. The workspace stays on the same disk in the same place;
the container has that one project bind-mounted at `/workspace` and nothing else
from the host. Files it writes are owned by the user Zelyq runs as, so Zelyq
reads and writes them exactly as before.

**What it stops**, each verified by a test that also runs against the local
driver and fails there:

- reading another project's files, or anything else on the host
- reaching a service on the host's loopback — an internal admin API, a database
- reaching another project's container over the network — every project shares one dedicated
  network with inter-container communication disabled
- a runaway build taking the machine down (memory, CPU and process limits)
- privilege escalation (`--cap-drop=ALL`, `no-new-privileges`, read-only root)
- **reaching the cloud instance metadata endpoint** (`169.254.169.254`), which on most providers
  hands out instance credentials to anything that asks it, unauthenticated. On by default; set
  `ZELYQ_CONTAINER_BLOCK_METADATA=false` to disable. The request is refused immediately rather than
  left to hang, so code that tries fails fast instead of stalling.

  This is the one thing container mode does that reaches outside objects Zelyq itself creates and
  destroys: a single rule, scoped to Zelyq's own project network, written into the host's
  `DOCKER-USER` firewall chain — the chain Docker reserves for operator rules exactly like this one,
  applied through a short-lived helper container rather than a direct `sudo` call. If it cannot be
  installed, a project can still be created — check `GET /api/health` for `metadata block FAILED`
  rather than assuming the protection held.

**What it does not stop by default, and this matters:**

- **Outbound network access is otherwise not filtered.** `npm install` needs the registry, and
  nothing distinguishes that from anything else the container might reach on your network. Only the
  metadata address above is refused.

So this narrows what an agent command, and now the preview, can reach. **It is
not a complete sandbox by default and should not be treated as one.**

#### Opt-in: a general egress allowlist

`ZELYQ_CONTAINER_EGRESS_ALLOWLIST` closes the rest of the gap, for an operator who wants it:

```env
ZELYQ_CONTAINER_EGRESS_ALLOWLIST=registry.npmjs.org,github.com
```

Unset (the default): nothing changes, egress stays unfiltered as described above. Set: project
containers can reach only the named hosts — everything else on the `zelyq-projects` network is
default-denied at the same `DOCKER-USER` chain the metadata rule uses, refused immediately rather
than left to hang. Each hostname is resolved and the result refreshed every five minutes, since a DNS
TTL is not a promise worth trusting a firewall to.

**There is no Zelyq-maintained default list, on purpose.** `registry.npmjs.org` alone resolves to a
dozen different addresses behind Cloudflare, and that set is not fixed — a list Zelyq shipped and
maintained would be a promise about addresses nobody on this team controls, and getting it wrong
breaks a real `npm install` silently rather than failing safely. This is the operator's list, sized to
what *your* deployment's projects actually need to reach, checked with `GET /api/health` for
`egress allowlist FAILED` the same way the metadata rule is.

This still is not a general sandbox: it filters by resolved IP address only, so a CDN fronting both
an allowed and a disallowed service behind the same address is not distinguished, and there is no TLS
inspection.

**A host that answers from a small, rotating pool of addresses can take a few refresh cycles to work
reliably.** Checked live, not assumed: `github.com` answered three different addresses across three
independent lookups a few minutes apart. Each resolved address is kept allowed for three refresh
cycles after it was last seen, specifically so a pool like that has time to be sampled rather than
being dropped the moment one cycle doesn't happen to repeat it — but on a freshly-enabled allowlist,
before that has had time to happen, a request can still occasionally land on an address the set
has not seen yet. A host behind a large, consistent range — `registry.npmjs.org`'s Cloudflare
anycast, for instance — does not show this at all.

Requires a container engine on the host. Commands cost about **120ms more** each
— roughly 2.4 seconds across a twenty-command turn, against turns measured in
minutes.

## Pipelines

Set in **Settings → Pipelines** (or by these variables until first saved there). See
[Pipelines](./pipelines.md).

| Variable | Default | What it does |
| --- | --- | --- |
| `ZELYQ_PIPELINE_LOCAL_RUNNER` | `container` | Where `runs-on: local` runs: `container` (a fresh container per run, needs Docker), `host` (directly on the server, as Zelyq's own user), or `off`. |
| `ZELYQ_PIPELINE_LOCAL_IMAGE` | `node:22-bookworm` | The image local runs start from. Needs `sh` and `tar`. |
| `ZELYQ_PIPELINE_ANDROID_IMAGE` | (empty: Zelyq's own, built here) | The image a local run with an Android build (`expo-build`, `store-build`) starts from. Empty: `zelyq/android-build`, with Node 22, Java 17 and the Android SDK, built on this server the first time it is needed (10–15 minutes, once) from `docker/android-build.Dockerfile`. x86_64 servers only. |
| `ZELYQ_PIPELINE_ANDROID_MEMORY` | `8g` | The memory a local run with an Android build may use; other local runs keep 4 GB. |
| `ZELYQ_PIPELINE_LOCAL_CONCURRENCY` | `0` | Local runs at the same time; the rest wait in line. `0` is automatic: one per two processors, with at least 2 GB of memory each, between 2 and 8. |

Local run containers join the projects' network (`zelyq-projects`) when it exists, so the same
metadata block and egress allowlist apply to them.

## Choosing a configuration

**Solo, on a laptop**
```env
ZELYQ_RUNTIME=local
DATABASE_URL=file:./data/zelyq.db
```

**On a VM you browse from your laptop**
```env
ZELYQ_SERVER_HOST=0.0.0.0
ZELYQ_SERVER_PORT=8081
ZELYQ_PREVIEW_HOST=<the VM address you browse to>
NODE_ENV=production
```
The server serves the built UI, so a single open port covers the UI, the API, and the WebSocket.
Previews still run on their own ports — open as many of `ZELYQ_PREVIEW_PORT_MIN..MAX` as you want
concurrent previews. Any non-loopback value here makes dev servers accept connections from outside
the VM, which is what actually matters; the web UI works out the address it shows and loads previews
at from the browser itself, so this no longer has to be the *exact* right value for previews to load
— a real, reachable address is still worth setting, though, since non-browser callers of the API still
get this value back verbatim.

**Set this before the first preview ever starts for a project, not after.** A running or previously-
started preview does not pick up a changed `ZELYQ_PREVIEW_HOST` on its own — restarting the server and
agent processes is not enough by itself. In `ZELYQ_RUNTIME=container`, Docker publishes a container's
port at *creation* time; a container created under the old, loopback-only setting keeps that binding
until it is actually removed, no matter what the setting says afterward. The symptom is exactly what
it looks like a broken deployment would produce — "refused to connect" in the preview panel — even
though the configuration is now correct. The fix: stop that project's preview (or, in container mode,
remove its container so a fresh one gets created) so it restarts under the current setting. This is
the single most common cause of "previews don't load" on a VM that's otherwise configured correctly,
and it gets confusing precisely because the *setting* isn't wrong by the time someone goes looking.

**A team, on one server**
```env
ZELYQ_RUNTIME=remote
ZELYQ_RUNTIME_URL=https://runtime.internal
ZELYQ_RUNTIME_TOKEN=…
DATABASE_URL=postgres://zelyq:…@db:5432/zelyq
ZELYQ_SERVER_HOST=0.0.0.0
NODE_ENV=production
```

Read the threat model in [SECURITY.md](../SECURITY.md) before the second one. Local mode has no
isolation and must not be shared.
