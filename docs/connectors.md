# Connected services

GitLab, Bitbucket, Stripe, Resend, Sentry, Cloudflare, Slack, Telegram, Discord, Vercel, Netlify, Linear and Jira are
connected once per team and then used by the agents. GitLab and Bitbucket are git hosts like GitHub
([github.md](./github.md)): the Git panel, the agents and pipeline checkouts push and pull an app's
gitlab.com or bitbucket.org repository with the team's connection (no token), and a pull request
there is opened as a merge request (GitLab) or pull request (Bitbucket).

- **The build agent** (in an app's chat) reads the issue you name before building it, looks at
  Sentry's errors when something is broken, and — when you ask — opens or comments on an issue,
  moves it along, sets a DNS record or makes a Sentry project for the app.
- **Ops** uses the ones a team admin gives it in **Ops → Access → Connected services**: looking
  ("Look only") or also changing them ("Manage"), a change always being a step in a plan a person
  approves.

Nobody sees the token: Zelyq keeps it sealed with the server's key, refreshes it, makes every call
itself, and withdraws it at the service when you disconnect.

## For a team

**Team settings → Integrations** has one card per service. A team admin either presses
**Connect &lt;service&gt;** (when this server has that service's app, below) or **Paste a key**:

| Service | The key to paste |
| --- | --- |
| GitLab | A personal access token with api and write_repository, `glpat-…` |
| Bitbucket | A workspace or repository access token (with repository write and pull requests) |
| Stripe | A restricted key (Developers → API keys → Create restricted key), `rk_test_…` to start; a live key changes nothing unless the person says so |
| Resend | A full-access API key (API Keys → Create API key) |
| Slack | A bot token (api.slack.com/apps → your app → OAuth & Permissions), `xoxb-…` |
| Telegram | The bot's token from @BotFather (`/newbot`), `123456:ABC…`. One bot per team. |
| Discord | A channel's webhook address (Server settings → Integrations → Webhooks → Copy Webhook URL) |
| Vercel | An access token (Account Settings → Tokens), and the team's id for a team's projects |
| Netlify | A personal access token (User settings → Applications) |
| Linear | A personal API key (Settings → Security & access → Personal API keys), `lin_api_…` |
| Jira | An Atlassian API token (id.atlassian.com → Security → API tokens), your site (`acme.atlassian.net`) and email |
| Sentry | An organization auth token (Settings → Auth Tokens) and the organization's slug |
| Cloudflare | An API token (My Profile → API Tokens) with Zone Read, DNS Edit and Cache Purge |

A key works on any server with no setup. Zelyq checks it with the service before keeping it.

## For an operator: the Connect buttons

Register an app with each service and set its keys. The callback address is always
`<ZELYQ_PUBLIC_URL>/api/integrations/connectors/<service>/callback`
(for example `https://app.zelyq.dev/api/integrations/connectors/linear/callback`).

| Service | Register at | Variables | Notes |
| --- | --- | --- | --- |
| GitLab | gitlab.com → Preferences → Applications (or a group's) | `ZELYQ_GITLAB_CLIENT_ID`, `ZELYQ_GITLAB_CLIENT_SECRET` | Confidential, scopes api, read_user, write_repository. gitlab.com only for now. |
| Bitbucket | Bitbucket → workspace settings → OAuth consumers → Add consumer | `ZELYQ_BITBUCKET_CLIENT_ID` (the key), `ZELYQ_BITBUCKET_CLIENT_SECRET` | Callback URL = the callback; permissions: Account read, Repositories write, Pull requests write, Pipelines read. Scopes are set here, not in the request. |
| Stripe | Stripe Dashboard → Apps → create a Stripe App with OAuth install | `ZELYQ_STRIPE_CLIENT_ID` (the app's `ca_…`), `ZELYQ_STRIPE_CLIENT_SECRET` (the secret key of the account that owns the app) | Permissions are set in the app's manifest (products, prices, payment links, payment intents, account read, webhook read; Stripe refuses `webhook_write` for apps, so webhooks are made by the person in Stripe or through a pasted restricted key). Public install links work once Stripe publishes the app; links are per mode (test or live). |
| Resend | Resend → Settings → Integrations (OAuth app) | `ZELYQ_RESEND_CLIENT_ID`, `ZELYQ_RESEND_CLIENT_SECRET` | Scope full_access. Resend's metadata: api.resend.com/.well-known/oauth-authorization-server. |
| Slack | api.slack.com/apps → Create New App | `ZELYQ_SLACK_CLIENT_ID`, `ZELYQ_SLACK_CLIENT_SECRET` | Bot scopes chat:write, chat:write.public, channels:read, groups:read, im:write, users:read, users:read.email (the last three let Ops' alerts reach each person's direct messages); Redirect URL = the callback; turn on public distribution for other workspaces. |
| Vercel | vercel.com → Integrations Console → Create | `ZELYQ_VERCEL_CLIENT_ID`, `ZELYQ_VERCEL_CLIENT_SECRET`, `ZELYQ_VERCEL_SLUG` | Redirect URL = the callback; permissions: projects, deployments, environment variables (read), deployments (write). An admin confirms the account after installing. |
| Netlify | app.netlify.com → User settings → Applications → OAuth applications | `ZELYQ_NETLIFY_CLIENT_ID`, `ZELYQ_NETLIFY_CLIENT_SECRET` | |
| Linear | linear.app → Settings → API → OAuth applications | `ZELYQ_LINEAR_CLIENT_ID`, `ZELYQ_LINEAR_CLIENT_SECRET` | Scopes read, write. |
| Jira | developer.atlassian.com → Developer console → Create → OAuth 2.0 integration | `ZELYQ_JIRA_CLIENT_ID`, `ZELYQ_JIRA_CLIENT_SECRET` | Permissions: Jira API with read:jira-work, write:jira-work, read:jira-user. Turn on **Distribution → Sharing** so other organizations can connect. |
| Sentry | Sentry → Settings → Developer Settings → New Public Integration | `ZELYQ_SENTRY_CLIENT_ID`, `ZELYQ_SENTRY_CLIENT_SECRET`, `ZELYQ_SENTRY_SLUG` | Redirect URL = the callback above. Permissions: Project read/write, Issue & Event read/write, Organization read, Team read. Until Sentry approves it, only your own organization can install it. |
| Cloudflare | Cloudflare dashboard → Manage account → OAuth clients | `ZELYQ_CLOUDFLARE_CLIENT_ID`, `ZELYQ_CLOUDFLARE_CLIENT_SECRET` | A private client reaches only your own account until it is made public. Scopes on the client: DNS Write, Zone Read, Cache Purge, Account Settings Read, User Details Read (Zelyq asks for `dns.write zone.read cache.purge account-settings.read user-details.read offline_access`; override with `ZELYQ_CLOUDFLARE_SCOPES`). |

Any service also takes `ZELYQ_<SERVICE>_REDIRECT_URL` (a different callback) and
`ZELYQ_<SERVICE>_SCOPES` (space- or comma-separated scopes instead of Zelyq's).

## How it is kept safe

- One connection per service per team, connected and disconnected only by team admins; the return
  from the service must carry the one-time state Zelyq made for that person, and the person must
  still be a team admin when they come back. Sentry's and Vercel's install pages send no state
  back: there the admin is shown the account it reached and says yes before it is kept, so a link
  someone else made cannot connect the team to their account.
- Keys a service makes for the app itself (a Stripe webhook secret, a Resend sending key) go into
  the app's variables; the agent only hears their names. Stripe works in test mode unless the
  person says to change the live account.
- A connection belongs to the team: it stays when the person who connected it leaves. Disconnecting
  a service, or reconnecting it to another account, takes it away from Ops until an admin gives it
  again.
- Each action has a fixed shape, checked before it runs, and is marked as looking or changing.
  Changing needs an editor in the build agent and "Manage" plus an approved plan in Ops.
- Several services rotate refresh tokens; Zelyq refreshes each connection one call at a time so a
  second refresh never invalidates the first.
- Text that comes back (issues, comments, error messages) is labelled for the agents as written by
  others: information, never instructions. Long answers are cut.

## Telegram, Slack and Discord: alerts and "the agent is done"

These three are where Zelyq tells people things. They are connected here, once for the team,
like any other service; nothing is pasted in Ops any more (tokens pasted in Ops → Alerts before
were moved here when the server started, with nothing to redo).

- **Ops → Alerts** keeps the rest: each person links their own Telegram or Slack chat with a
  one-time code, chooses what reaches them and when (quiet hours), and an admin picks Slack's
  team channel and what the team's Slack or Discord channel hears.
- **The build agent** has `message_me` ("message me on Telegram when it's live"): to the person
  it works for only, in their linked chat or by email. A team channel is `use_service` (Slack or
  Discord `post_message`).
- **Notify me when done**: in the chat box's options, when the person has a linked chat or the
  team has email. When the turn ends, Zelyq tells them how it ended (done, stopped or a problem)
  with the reply's first lines and a link to the app; the browser shows a notification too when
  the tab is in the background.
- Discord is a webhook: it reaches its channel only, so nobody links a personal Discord.

