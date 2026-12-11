# Getting started

## Requirements

- **Node 20.11 or newer** (22 recommended). `node -v` to check.
- **pnpm 9** — `corepack enable` gives you the version this repo pins.
- An API key for one model provider:
  - **Claude** — <https://console.anthropic.com/settings/keys>, or
  - **Gemini** — <https://aistudio.google.com/apikey>.

## Install and run

```bash
git clone https://github.com/CrowPus/Zelyq.git
cd Zelyq
pnpm install

pnpm db:migrate       # creates ./data/zelyq.db
pnpm dev
```

Three processes start:

| Process | URL | What it does |
| --- | --- | --- |
| web | <http://localhost:5173> | The UI you use |
| server | <http://127.0.0.1:8787> | API, WebSocket, database |
| agent | <http://127.0.0.1:8788> | Model loop and tools |

Open the web URL and create the first account. It administers the instance and owns a team.

You do not need a `.env` file. Model keys and every other credential are entered in **Settings** or
kept in **Vault**. A `.env` is only for running Zelyq on a server (its address, ports, database and
public URL): see [Self-hosting](./self-hosting.md).

## Windows

It works on Windows (PowerShell or Windows Terminal — no WSL needed). Two
things to know:

- **`Cannot find native binding` / a missing `@rolldown/binding-win32-x64-msvc`
  on first run.** The lockfile does declare that binary; this is a stale entry
  in pnpm's content-addressable store (the `npm/cli#4828` category — the
  package manager's cache, not this repo). Fix:

  ```powershell
  pnpm install --force
  ```

  If that alone doesn't clear it, `rmdir /s /q node_modules; pnpm store prune;
  pnpm install`.

- **Prefer a plain path over a synced folder** — OneDrive / Dropbox / Google
  Drive lock and partially-write `node_modules`, which is what makes the store
  corruption above more likely in the first place. `C:\dev\zelyq` beats
  `…\OneDrive\Desktop\zelyq`.

## Your team and your keys

- **Team:** the team you are working in is at the top of the sidebar. Invite people from
  **Team**, give each a role (viewer, editor, admin, owner); every module follows it.
- **Model key:** open **Settings → Model**, choose a provider, and add its API key: type it, or
  pick it **From Vault**. Keys are encrypted and never shown again.
- **Vault:** keep keys you use in more than one place in **Vault** and pick them wherever a key is
  asked for. See [Vault](./vault.md).

## Your first app

1. **Create an app.** Open **Apps** and click **New app**. Pick a stack in the dialog:
   **React + Vite + Tailwind** (the default), **Next.js** (App Router, server rendering, SEO and
   forms built in), **React + FastAPI** (with a Python backend), or **Expo — React Native**, which previews in the browser via Expo web. It scaffolds into
   `./workspace/<app-id>`; those are ordinary files, open them in your editor if you like.
2. **Start the preview.** The first start runs `npm install`, so give it a minute. An Expo app's
   first Metro build takes a minute or two more on top. The dev server gets a port from
   the configured range and the UI embeds it. An Expo app runs on web only here; device and
   store builds are a separate step outside Zelyq.
3. **Ask for a change.** Something concrete works best:
   *"Add a pricing page with three tiers and a monthly/annual toggle, linked from the header."*
4. **Watch it work.** Tool calls appear as they run — expand one to see its output. Files the agent
   touches refresh in the file tree.

## Next: test it, deploy it

Once you have an app, the [tutorial](./tutorial.md) takes it the rest of the way, step by step: a
secret in Vault, a pipeline that tests it, your own machine as a runner, a deploy with automatic roll
back, and runs on every GitHub push and pull request.

## Modes

Under the composer is a row of buttons. The default (no mode) is fine for a bounded change.
For anything bigger:

- **Engineer Mode** (👷) — for a feature or refactor you want to review: it states its purpose,
  separates what it verified from what it assumed, and names the alternative it didn't pick.
- **Architect Mode** (🧭) — for a whole app or subsystem: it interviews you, writes a full design
  package to `architecture/` (including a `DESIGN.md` design system), waits for "build it", then
  builds, verifies, and runs the **Designer agent** to apply the design.
- **Auto Mode** (∞, with Architect on) — runs the build passes on its own to a ceiling.
- In Engineer Mode, ask *"make it look professionally designed"* to call the Designer agent on an
  existing app.

Full detail: [modes.md](./modes.md).

## Cloning a site

Type `/` in the composer and pick **`/clone`**, then paste a URL —
`/clone https://the-site.com`. The agent visits it with a real browser, walks the same-origin
pages, and rebuilds it page for page in your project's stack: it writes a `REPLICA.md` build plan
first, mirrors the images and fonts it can (substitutes the rest, and tells you which in
`asset-gaps.md`), then screenshot-diffs its version against the original and closes the gap. The
capture bundle lands in `clone/<host>/` if you want to inspect it. Public pages only — if the
site needs a login or blocks bots, the agent stops and asks. Only clone sites you own or have
permission to reproduce; the assets it copies in are yours to license. An operator can turn the
feature off with `ZELYQ_CLONE_ENABLED=false`.

## Building from a Figma design

If the operator has registered a Figma OAuth app, connect Figma in **Settings**, then use
**`/figma`** with a frame's *Copy link* URL. The server pulls the frame's structure, a render,
the assets, and the design tokens from Figma (the token never reaches the agent) into
`design/<file-key>/`; the agent writes a `REPLICA.md`, turns the tokens into the project's theme
and a `DESIGN.md`, rebuilds the frame — auto-layout becomes flexbox, not absolute positioning —
and diffs against the render. One file, up to 15 frames. It reads frames, not prototype flows.

## Troubleshooting

**"No … API key is set"**: the selected provider has no key in Settings. Open **Settings → Model**
and add it, typed or **From Vault**. Keys are not read from `.env`. One that is there the first time
Zelyq starts is copied into Settings once, and the server log names it. A key that shows
**missing** next to its Vault name points at a secret that was deleted from Vault: pick another or
type one.

**Nothing loads in the browser at all, on a VM or another remote machine** — check this first,
before anything else here. `ZELYQ_SERVER_HOST` and `ZELYQ_WEB_HOST` default to `127.0.0.1`, so the
server and the web dev server only accept connections from the machine they're running on — browsing
to the VM's public address gets refused even though everything is actually working. Set
`ZELYQ_SERVER_HOST=0.0.0.0` (and `ZELYQ_WEB_HOST=0.0.0.0` if you're running the web dev server
separately, rather than the built UI the server can serve on its own in `NODE_ENV=production`) — see
[Choosing a configuration](./configuration.md#choosing-a-configuration) for a full VM example.

**The preview never becomes ready** — open the Logs panel. Nearly always a dependency install
failure or a syntax error in generated code. Ask the agent to fix what the log says.

**The preview says the page refused to connect, but the rest of the app loads fine** — the same
cause as above, one level down: `ZELYQ_PREVIEW_HOST` also defaults to `127.0.0.1`, so project preview
servers only accept connections from the machine they're running on too, separately from the setting
above. Set it to your VM's address (or `0.0.0.0`). If a project's preview was already started before
you set this, changing the variable alone will not fix it: stop that project's preview so a fresh one
starts under the new setting (in `ZELYQ_RUNTIME=container`, Docker bakes a container's port binding
in when it's created, so an existing container needs to be removed, not just restarted). This is the
most common thing that looks like a broken deployment on a VM but is actually just this one setting.

**A pipeline fails with "Docker is not available", but `docker ps` works** — Zelyq was started
before its user was added to the `docker` group, and a running process keeps the groups it started
with. Stop every Zelyq process and start it again from a fresh login. Steps to check and fix it:
[Pipelines → "Docker is not available"](./pipelines.md#docker-is-not-available-but-docker-ps-works).

**Port already in use** — another Zelyq or dev server is holding it. Change `ZELYQ_SERVER_PORT`,
`ZELYQ_AGENT_PORT`, or the `ZELYQ_PREVIEW_PORT_*` range in `.env`.

**Nothing streams into the chat** — check `/api/health`. If `agent.status` is not `ok`, the agent
process is down or `ZELYQ_AGENT_URL` points somewhere wrong.

## Where things live

```
./data/zelyq.db          the database (SQLite by default)
./workspace/<id>/        one directory per project — real files
./workspace/.snapshots/  snapshot copies
```

Deleting `./data` and `./workspace` resets Zelyq completely.
