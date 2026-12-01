# Connect your app to Zelyq (OAuth and the public API)

Your tool can work with a person's Zelyq team: see their apps, start pipeline runs, watch deploys, restart an app. It works the way "Sign in with GitHub" or Cloudflare's OAuth clients do. The person presses **Connect** in your tool and Zelyq asks them **Allow or Deny**. If they allow it, your tool gets a token for Zelyq's public API.

- The token acts as **that person**, on **one team** they choose, within the **scopes** they allowed.
- It never reaches past their own role in that team. If they leave the team or take the connection back, the token stops working at once.
- Your tool never sees the person's password.

The examples use `https://zelyq.example` as the server's address. Use the address of the Zelyq you connect to, such as your own self-hosted server.

## 1. Register your app

In Zelyq, open **Team settings → Your apps (OAuth)** and press **Register an app**. Only team admins can do this.

| Field | What it is |
| --- | --- |
| Name, description, website, logo | Shown on the Allow or Deny page. |
| Return addresses | Where Zelyq sends the person back after they answer. They are matched exactly, except that for `http://127.0.0.1` and `http://localhost` any port is accepted, so a desktop tool can listen on whichever port is free. Use `https`, `http://localhost` (or `127.0.0.1`) for a desktop tool, or an app address like `com.example.app:/callback` for a phone app. |
| Scopes | What your app may ask for (see below). |
| Kind | **Server app**: it gets a **client secret**, which you keep on your server. **Phone or desktop app**: it gets no secret and must use PKCE. |
| Events address | Optional: an `https` address Zelyq sends events to (see section 6). |

You get a **client ID** and, for a server app, a **client secret**. The secret is shown **once**. Zelyq keeps only a fingerprint of it, and **New secret** replaces it.

### Private, then public

A new app is **private**. Only members of the team that registered it can connect it, and only to that team. That is enough to build and test.

To let anyone connect it, you have to prove you own the website:

1. On the app's page, copy the DNS record Zelyq shows you. It is a `TXT` record at `_zelyq.<your website's host>` with the value `zelyq-app-verification=…`. A TXT record with that value on the host itself also works.
2. Add the record at your DNS provider. Then press **Check the record**.
3. Once it is verified, switch the app to **Public**.

Moving the website to another address, or switching the app back to private, makes it private again. Every connection from other teams then ends.

## 2. Scopes

`profile` is always included. Ask for only what you need, so the person is more likely to say yes.

| Scope | Lets your app |
| --- | --- |
| `profile` | See the person's name and email address, and the team they chose. |
| `apps:read` | See the team's apps. |
| `apps:write` | Create apps in the team. |
| `pipelines:read` | See pipelines, their runs and run logs. |
| `pipelines:run` | Start and cancel pipeline runs. |
| `deployments:read` | See environments, deploys and how deployed apps are doing. |
| `deployments:write` | Restart, stop and start deployed apps. |

A person whose role in the team is **viewer** can't allow the scopes that change things (`apps:write`, `pipelines:run`, `deployments:write`). Every call is also checked against the person's role, just as on the website.

## 3. Ask the person (authorization code flow)

Send the person's browser to:

```
https://zelyq.example/oauth/authorize
  ?response_type=code
  &client_id=zlq_app_…
  &redirect_uri=https://your.app/callback
  &scope=apps:read pipelines:read pipelines:run
  &state=<a random value you check when they come back>
  &code_challenge=<BASE64URL(SHA256(verifier))>
  &code_challenge_method=S256
```

- **PKCE** (`code_challenge`) is **required** for apps with no secret. It is recommended for every app.
- If `scope` is left out, the app asks for every scope it is registered for.
- The person signs in to Zelyq if they need to, chooses a team and presses **Allow** or **Deny**.
- They come back to your return address:
  - Allowed: `https://your.app/callback?code=zlq_code_…&state=…`. The code works once, for 10 minutes.
  - Denied, or the request was wrong: `?error=access_denied` (or `invalid_scope`, `invalid_request`, `unsupported_response_type`) with `error_description` and your `state`.
- If the client ID or the return address is not one Zelyq knows, Zelyq does **not** send the person back. It shows the problem on its own page instead.

## 4. Trade the code for tokens

```
POST https://zelyq.example/oauth/token
Content-Type: application/x-www-form-urlencoded
Authorization: Basic base64(client_id:client_secret)

grant_type=authorization_code
&code=zlq_code_…
&redirect_uri=https://your.app/callback
&code_verifier=<the verifier, if you sent a challenge>
```

You can also send `client_id` and `client_secret` as fields instead of the `Authorization` header. A phone or desktop app sends only `client_id`. Zelyq also accepts a JSON body.

```json
{
  "access_token": "zlq_at_…",
  "token_type": "Bearer",
  "expires_in": 3600,
  "refresh_token": "zlq_rt_…",
  "scope": "profile apps:read pipelines:read pipelines:run",
  "team_id": "tem_…"
}
```

- An **access token** lasts an hour. A **refresh token** lasts 60 days and works **once**.
- To get a new pair, send `grant_type=refresh_token&refresh_token=zlq_rt_…`. You can add a narrower `scope` if you want fewer permissions.
- If the person leaves the team, is suspended, or the feature is switched off for them, refreshing fails with `invalid_grant` and events for that team stop.
- If a refresh token, or a code, is used a **second time**, every token from that sign-in ends and the person has to connect again. This protects them if a token was stolen. Always keep the newest refresh token.
- To end the tokens yourself, for example when the person disconnects in your tool, send `POST /oauth/revoke` with `token=…`, authenticated the same way. The answer is always `200`.
- Errors follow the OAuth standard: `{"error": "invalid_grant", "error_description": "…"}`.

## 5. Call the API

Send the access token on every call: `Authorization: Bearer zlq_at_…`. A browser's Zelyq session never opens this API. Answers are JSON. Errors look like `{"error": {"code", "message", "details": {"reason"}}}`:

- `401` with `reason: invalid_token`: the token has expired or was taken back. Refresh it.
- `403` with `reason: insufficient_scope`: the person didn't allow that scope.
- `403` otherwise: the person's role doesn't allow it.
- `404`: not found, or not on this team.

Calls are limited to 300 a minute per token.

| Call | Scope | What it does |
| --- | --- | --- |
| `GET /api/v1/me` | `profile` | The person, the team, their role and the scopes you have. |
| `GET /api/v1/apps` | `apps:read` | The team's apps. |
| `GET /api/v1/apps/:id` | `apps:read` | One app. |
| `POST /api/v1/apps` | `apps:write` | Creates an app: `{"name", "description"?, "template"?, "gitUrl"?}`. `gitUrl` must be a public `https` repository. Needs the editor role. |
| `GET /api/v1/pipelines` | `pipelines:read` | The team's pipelines and their last run. |
| `GET /api/v1/pipelines/:id` | `pipelines:read` | One pipeline, with its file. |
| `GET /api/v1/pipelines/:id/runs` | `pipelines:read` | Its runs, newest first. |
| `POST /api/v1/pipelines/:id/runs` | `pipelines:run` | Starts a run: `{"ref"?, "inputs"?}`. |
| `GET /api/v1/runs/:id` | `pipelines:read` | One run, with its stages and steps. |
| `GET /api/v1/runs/:id/log` | `pipelines:read` | The run's log as plain text, with secrets masked. |
| `POST /api/v1/runs/:id/cancel` | `pipelines:run` | Cancels a run. |
| `GET /api/v1/environments` | `deployments:read` | Environments and the apps live on each. |
| `GET /api/v1/environments/:id/deployments?app=` | `deployments:read` | An environment's deploys, newest first. |
| `GET /api/v1/deployments/:id` | `deployments:read` | One deploy and its log. |
| `GET /api/v1/environments/:id/apps/:app` | `deployments:read` | A deployed app right now: running, CPU, memory, latest output. |
| `POST /api/v1/environments/:id/apps/:app/actions` | `deployments:write` | `{"action": "restart" \| "stop" \| "start"}`. |

```sh
curl -H "Authorization: Bearer $TOKEN" https://zelyq.example/api/v1/me
```

The API and `/oauth/token` are for your server or your phone or desktop app. Web pages on another site can't call them directly: the server doesn't send CORS headers for them. A web app trades the code on its own server.

## 6. Events

Instead of asking again and again, let Zelyq tell you. Set an **events address** and choose which events you want. Zelyq sends an event for a team only if someone on that team connected your app and allowed the scope that event needs.

| Event | Needs | `data` |
| --- | --- | --- |
| `app.created` | `apps:read` | `app_id`, `name` |
| `app.deleted` | `apps:read` | `app_id`, `name` |
| `pipeline_run.finished` | `pipelines:read` | `run_id`, `pipeline_id`, `number`, `status`, `trigger`, `started_at`, `finished_at` |
| `deployment.finished` | `deployments:read` | `deployment_id`, `environment_id`, `app`, `number`, `status`, `kind`, `url` |

Each event is a `POST` with a JSON body:

```json
{ "id": "oad_…", "type": "pipeline_run.finished", "created_at": "…", "team_id": "tem_…", "data": { … } }
```

It comes with these headers:

- `zelyq-event-id` and `zelyq-event-type`.
- `zelyq-signature: t=<unix seconds>,v1=<hex>`. Here `v1` is the HMAC-SHA256 of `"<t>.<body>"`, keyed with your app's **events secret**. The events secret is shown once, when the events address is first set, and can be replaced.

Check the signature, and that `t` is recent, before you trust an event. Answer with any `2xx`. Zelyq tries again after 30 seconds, 1 minute, 2 minutes and so on, up to an hour apart, for a day. Each event has an `id`, so handle each one only once.

**Send a test event** on the app's page sends a `ping`. The page lists the last 50 events and how each one went. Events go only to public addresses, never to this server or a private network.

## 7. What people see

- **Account → Connected apps**: every app a person connected, on which team, with what scopes and when it was last used. **Disconnect** ends it at once.
- **Team settings → Connected apps**: admins see every member's connections to the team and can end any of them. Other members see their own.
- The team's **activity log** records registering, changing and deleting apps, new secrets, public or private, and every connection and disconnection.
- A server administrator can switch the whole feature off for everyone, a plan, a team or a person ("Apps that connect to Zelyq").

## Not in this version

- Your app acts as one person on one team. To reach two teams, the person connects twice.
- There are no calls yet for the editor's chat with the build agent, files, Vault values or Ops.
- Calls from web pages on another site (CORS) aren't supported.
