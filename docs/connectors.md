# Connected services

Linear, Jira, Sentry and Cloudflare are connected once per team and then used by the agents:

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
| Linear | linear.app → Settings → API → OAuth applications | `ZELYQ_LINEAR_CLIENT_ID`, `ZELYQ_LINEAR_CLIENT_SECRET` | Scopes read, write. |
| Jira | developer.atlassian.com → Developer console → Create → OAuth 2.0 integration | `ZELYQ_JIRA_CLIENT_ID`, `ZELYQ_JIRA_CLIENT_SECRET` | Permissions: Jira API with read:jira-work, write:jira-work, read:jira-user. Turn on **Distribution → Sharing** so other organizations can connect. |
| Sentry | Sentry → Settings → Developer Settings → New Public Integration | `ZELYQ_SENTRY_CLIENT_ID`, `ZELYQ_SENTRY_CLIENT_SECRET`, `ZELYQ_SENTRY_SLUG` | Redirect URL = the callback above. Permissions: Project read/write, Issue & Event read/write, Organization read, Team read. Until Sentry approves it, only your own organization can install it. |
| Cloudflare | Cloudflare dashboard → Manage account → OAuth clients | `ZELYQ_CLOUDFLARE_CLIENT_ID`, `ZELYQ_CLOUDFLARE_CLIENT_SECRET` | A private client reaches only your own account until it is made public. If Cloudflare names its scopes differently, set `ZELYQ_CLOUDFLARE_SCOPES`. |

Any service also takes `ZELYQ_<SERVICE>_REDIRECT_URL` (a different callback) and
`ZELYQ_<SERVICE>_SCOPES` (space- or comma-separated scopes instead of Zelyq's).

## How it is kept safe

- One connection per service per team, connected and disconnected only by team admins; the return
  from the service must carry the one-time state Zelyq made for that person (Sentry's install page
  sends none, so the pending connect is tied to the person who started it), and the person must
  still be a team admin when they come back.
- Each action has a fixed shape, checked before it runs, and is marked as looking or changing.
  Changing needs an editor in the build agent and "Manage" plus an approved plan in Ops.
- Several services rotate refresh tokens; Zelyq refreshes each connection one call at a time so a
  second refresh never invalidates the first.
- Text that comes back (issues, comments, error messages) is labelled for the agents as written by
  others: information, never instructions. Long answers are cut.
