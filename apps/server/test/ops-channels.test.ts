import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { runMigrations, type Store } from "@zelyq/db";
import { buildServer, type ZelyqServer } from "../src/app.js";
import type { ServerConfig } from "../src/config.js";
import { OPS_ACTIONS } from "../src/services/ops/catalogue.js";
import {
  type ChannelService,
  cleanPrefs,
  discordWebhook,
  type Http,
  inQuietHours,
  telegramToken,
} from "../src/services/ops/channels.js";

/**
 * Channels (075 Step 2): connecting Telegram, Slack and Discord with stand-ins
 * for their APIs (no network); linking a person with a one-time code (right,
 * wrong, expired, reused); an unlinked chat is ignored; each person's choices
 * and quiet hours; a person who left loses their links; tokens never come back
 * out; only a Discord address is accepted as a Discord webhook.
 */

const tmp = path.join(os.tmpdir(), `zelyq-ops-channels-${Date.now()}`);
const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const config: ServerConfig = {
  host: "127.0.0.1",
  port: 0,
  logLevel: "silent",
  isProduction: true,
  corsOrigin: ["*"],
  databaseUrl: `file:${path.join(tmp, "ops-channels.db")}`,
  agentUrl: "http://127.0.0.1:59995",
  provider: "anthropic",
  model: "claude-opus-5",
  effort: "high",
  allowRegistration: true,
  sessionTtlDays: 30,
  templatesDir: path.join(repoRoot, "templates"),
  webDir: null,
  secretKey: undefined,
  secretKeyFile: path.join(tmp, "secret.key"),
  attachmentsDir: path.join(tmp, "attachments"),
  uploadedSkillsDir: path.join(tmp, "skills"),
  pipelinesDir: path.join(tmp, "pipelines"),
  publicUrl: "https://zelyq.example",
  runtime: {
    kind: "local",
    workspaceDir: path.join(tmp, "workspace"),
    execTimeoutMs: 30_000,
    previewPortRange: [4952, 4955],
    previewHost: "127.0.0.1",
  },
};

const TOKEN = "123456789:AAH-standinTokenForTestsOnly_abcdefghij";
const OTHER_TOKEN = "987654321:AAH-anotherStandinTokenForTests_abcdef";
const SLACK_TOKEN = "xoxb-1111-2222-standinslacktoken";
const WEBHOOK = "https://discord.com/api/webhooks/42/standin-webhook-token";

let server: ZelyqServer;
let store: Store;
let channels: ChannelService;
let teamId: string;
let otherTeamId: string;
let ownerCookie: string;
let viewerCookie: string;
let ownerId: string;
let viewerId: string;

/** Every call the stand-ins received, and what Telegram has waiting to be read. */
const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
const updates: unknown[] = [];
let updateId = 100;
const sent = (method: string) =>
  calls.filter((call) => call.url.endsWith(`/${method}`) || call.url.includes(`/${method}?`));

const standIn: Http = async (url, init) => {
  const body = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
  calls.push({ url, body });
  const ok = (result: unknown) => ({ status: 200, body: JSON.stringify({ ok: true, result }) });
  if (url.startsWith("https://api.telegram.org/")) {
    const token = url.split("/bot")[1]?.split("/")[0];
    if (token !== TOKEN && token !== OTHER_TOKEN)
      return { status: 401, body: JSON.stringify({ ok: false, description: "Unauthorized" }) };
    if (url.endsWith("/getMe"))
      return ok({ id: token === TOKEN ? 1234 : 9876, username: "zelyq_test_bot", is_bot: true });
    if (url.endsWith("/getUpdates")) {
      const offset = Number(body.offset ?? 0);
      const waiting = (updates as Array<{ update_id: number }>).filter(
        (update) => update.update_id >= offset,
      );
      return ok(waiting);
    }
    if (url.endsWith("/sendMessage")) return ok({ message_id: 1 });
  }
  if (url.startsWith("https://slack.com/api/")) {
    if (init.headers?.authorization !== `Bearer ${SLACK_TOKEN}`)
      return { status: 200, body: JSON.stringify({ ok: false, error: "invalid_auth" }) };
    if (url.includes("/auth.test"))
      return {
        status: 200,
        body: JSON.stringify({ ok: true, team: "Acme", team_id: "T1", user_id: "UBOT" }),
      };
    if (url.includes("/users.lookupByEmail")) {
      const email = new URL(url).searchParams.get("email");
      return email === "viewer@example.com"
        ? { status: 200, body: JSON.stringify({ ok: true, user: { id: "U77", name: "vee" } }) }
        : { status: 200, body: JSON.stringify({ ok: false, error: "users_not_found" }) };
    }
    if (url.includes("/chat.postMessage"))
      return { status: 200, body: JSON.stringify({ ok: true, ts: "1" }) };
  }
  if (url.startsWith("https://discord.com/api/webhooks/")) {
    if (init.method === "GET")
      return { status: 200, body: JSON.stringify({ id: "42", name: "ops-alerts" }) };
    return { status: 200, body: "{}" };
  }
  return { status: 404, body: "{}" };
};

/** Connected the one way there is: Team settings → Integrations, by pasting the key. */
const connectService = (cookie: string, team: string, service: string, key: string) =>
  inject(cookie, "POST", `/api/teams/${team}/services/${service}/key`, { key });

const inject = (
  cookie: string,
  method: "GET" | "POST" | "PUT" | "DELETE",
  url: string,
  payload?: unknown,
) =>
  server.app.inject({
    method,
    url,
    headers: { cookie },
    ...(payload === undefined ? {} : { payload: payload as never }),
  });

async function login(email: string) {
  const response = await server.app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { email, password: "correct-horse-battery" },
  });
  return `zelyq_session=${response.cookies.find((c) => c.name === "zelyq_session")?.value}`;
}

async function register(email: string, name: string) {
  const response = await server.app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email, name, password: "correct-horse-battery" },
  });
  return `zelyq_session=${response.cookies.find((c) => c.name === "zelyq_session")?.value}`;
}

/** A message the bot receives, as Telegram would hand it over. */
function incoming(text: string, chatId = 555, type = "private") {
  updateId += 1;
  updates.push({
    update_id: updateId,
    message: { text, chat: { id: chatId, type, username: "founder", first_name: "F" } },
  });
}
const pollNow = async () => {
  const channel = await store.ops.channels.find(teamId, "telegram");
  assert.ok(channel);
  await channels.poll(channel, 0);
};
const repliesTo = (chatId: number) =>
  sent("sendMessage")
    .filter((call) => String(call.body.chat_id) === String(chatId))
    .map((call) => String(call.body.text));

before(async () => {
  await fs.mkdir(tmp, { recursive: true });
  await runMigrations(config.databaseUrl);
  server = await buildServer(config);
  store = server.store;
  channels = server.opsChannels;
  channels.http = standIn;
  // Integrations reaches the same stand-ins.
  server.connectors.fetch = async (url, init) => {
    const headers: Record<string, string> = {};
    for (const [name, value] of new Headers(init?.headers).entries()) headers[name] = value;
    const answer = await standIn(url, {
      method: (init?.method ?? "GET") as "GET" | "POST",
      headers,
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    return new Response(answer.body, { status: answer.status });
  };
  ownerCookie = await register("owner@example.com", "Owner");
  viewerCookie = await register("viewer@example.com", "Vee");
  const otherCookie = await register("other@example.com", "Other");
  teamId = (await inject(ownerCookie, "GET", "/api/teams")).json().teams[0].id;
  otherTeamId = (await inject(otherCookie, "GET", "/api/teams")).json().teams[0].id;
  await inject(ownerCookie, "POST", `/api/teams/${teamId}/members`, {
    email: "viewer@example.com",
    role: "viewer",
  });
  ownerId = (await store.users.findByEmail("owner@example.com"))?.id as string;
  viewerId = (await store.users.findByEmail("viewer@example.com"))?.id as string;
});

beforeEach(() => {
  calls.length = 0;
});

after(async () => {
  await server?.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

test("an admin connects Telegram in Integrations; the token is checked, kept there encrypted and never shown again", async () => {
  const bad = await connectService(ownerCookie, teamId, "telegram", "not a token");
  assert.equal(bad.statusCode, 400);
  const refused = await connectService(
    ownerCookie,
    teamId,
    "telegram",
    "111111111:AAH-wrongButWellFormedTokenxxxxxxxxxxxx",
  );
  assert.equal(refused.statusCode, 400);
  assert.match(refused.body, /Telegram did not accept it/);
  assert.ok(!refused.body.includes("AAH-wrong"), "a token never comes back in an error");

  const viewer = await connectService(viewerCookie, teamId, "telegram", TOKEN);
  assert.equal(viewer.statusCode, 403, "only an admin connects a service");

  // Pasting BotFather's whole message, full stop and all, is how people do it.
  const done = await connectService(
    ownerCookie,
    teamId,
    "telegram",
    `Use this token to access the HTTP API:\n${TOKEN}.\nKeep your token secure`,
  );
  assert.equal(done.statusCode, 200, done.body);
  assert.ok(!done.body.includes(TOKEN));
  const view = (await inject(ownerCookie, "GET", `/api/teams/${teamId}/ops/channels`)).json();
  assert.equal(view.channels[0].name, "@zelyq_test_bot", "Ops knows it at once");
  const row = await store.ops.channels.find(teamId, "telegram");
  assert.ok(row && !row.secret.includes(TOKEN), "Ops keeps no copy of the token");
  assert.equal((await channels.withOwnSecret()).length, 0);
  const cards = (await inject(ownerCookie, "GET", `/api/teams/${teamId}/services`)).json();
  assert.equal(
    cards.services.find((card: { id: string }) => card.id === "telegram")?.connection?.account,
    "@zelyq_test_bot (Telegram)",
  );
  assert.equal(
    await store.vault.findByName(teamId, "TELEGRAM_BOT_TOKEN"),
    null,
    "not in the Vault",
  );

  // The same bot cannot read its messages for two teams.
  const twice = await connectService(ownerCookie, otherTeamId, "telegram", TOKEN);
  assert.ok([403, 404].includes(twice.statusCode), "the owner is not in the other team");
  const otherCookie = await login("other@example.com");
  const stolen = await connectService(otherCookie, otherTeamId, "telegram", TOKEN);
  assert.equal(stolen.statusCode, 400);
  assert.match(stolen.body, /already connected to another team/);
  assert.equal(await server.connectors.isConnected(otherTeamId, "telegram"), false);
});

test("the bot token is found in whatever was pasted", () => {
  const real = "1234567890:AAH-standinTokenForPasteTests_abcde";
  for (const pasted of [
    real,
    ` ${real}. `,
    `Use this token to access the HTTP API:\n${real}\nKeep your token secure`,
    `Use this token to access the HTTP API:${real}Keep your token secure and store it safely`,
    real.replace("-", "\u2011"),
    real.replace("-", "\u2013"),
    `${real.slice(0, 12)}\u200B${real.slice(12)}`,
  ])
    assert.equal(telegramToken(pasted), real, JSON.stringify(pasted));
  assert.equal(telegramToken("123:short"), null);
  assert.equal(telegramToken("hello"), null);
});

test("linking with a code: it works once, in a private chat, for its own team, before it expires", async () => {
  // A stranger writing to the bot, and a group: nothing happens, nothing is answered.
  incoming("hello", 900);
  incoming("/start ABCDEFGH", 901, "group");
  await pollNow();
  assert.deepEqual(repliesTo(900), []);
  assert.deepEqual(repliesTo(901), []);

  // A wrong code is answered as wrong and links nothing.
  incoming("/start WRONGCODE", 555);
  await pollNow();
  assert.match(repliesTo(555)[0] ?? "", /did not work/);
  assert.equal((await store.ops.channelLinks.listForTeam(teamId)).length, 0);

  const start = await inject(
    ownerCookie,
    "POST",
    `/api/teams/${teamId}/ops/channels/telegram/link`,
  );
  assert.equal(start.statusCode, 200, start.body);
  const { code, url } = start.json();
  assert.equal(url, `https://t.me/zelyq_test_bot?start=${code}`);
  incoming(`/start ${code}`, 555);
  await pollNow();
  assert.match(repliesTo(555).at(-1) ?? "", /^Linked\. Owner will get Zelyq alerts here/);
  const links = await store.ops.channelLinks.listForTeam(teamId);
  assert.equal(links.length, 1);
  assert.equal(links[0]?.userId, ownerId);
  assert.equal(links[0]?.chatId, "555");

  // The same code again, from someone else: used, so nothing.
  incoming(`/start ${code}`, 777);
  await pollNow();
  assert.match(repliesTo(777)[0] ?? "", /did not work/);
  assert.equal((await store.ops.channelLinks.listForTeam(teamId)).length, 1);

  // An expired code: nothing.
  const late = await channels.startLink(
    teamId,
    "telegram",
    { id: viewerId, email: "viewer@example.com" },
    new Date(Date.now() - 16 * 60_000),
  );
  incoming(`/start ${late.code}`, 778);
  await pollNow();
  assert.match(repliesTo(778)[0] ?? "", /did not work/);

  // Read messages are not read twice.
  calls.length = 0;
  await pollNow();
  assert.equal(sent("sendMessage").length, 0);
});

test("each person hears what they chose, where they chose; quiet hours hold all but urgent", async () => {
  const notice = {
    title: "Down: shop on production does not answer",
    lines: ["What the check saw: no answer"],
    link: "https://zelyq.example/ops#status",
    teamWide: false,
  };
  await channels.notify(teamId, [ownerId], { ...notice, audience: "urgent" });
  assert.equal(repliesTo(555).length, 1);
  assert.match(
    repliesTo(555)[0] ?? "",
    /Down: shop on production does not answer[\s\S]*ops#status/,
  );

  // Owner takes Telegram off warnings, and sets quiet hours around now.
  const now = new Date();
  const hh = (offset: number) =>
    `${String((now.getUTCHours() + offset + 24) % 24).padStart(2, "0")}:00`;
  const prefs = await inject(ownerCookie, "PUT", `/api/teams/${teamId}/ops/notify`, {
    urgent: ["email", "telegram"],
    warning: ["email"],
    approval: ["telegram"],
    weekly: ["email"],
    quietFrom: hh(-1),
    quietTo: hh(1),
    timeZone: "UTC",
  });
  assert.equal(prefs.statusCode, 200, prefs.body);
  calls.length = 0;
  await channels.notify(teamId, [ownerId], { ...notice, audience: "warning" });
  assert.equal(repliesTo(555).length, 0, "warnings: email only, as chosen");
  await channels.notify(teamId, [ownerId], { ...notice, audience: "approval" });
  assert.equal(repliesTo(555).length, 0, "quiet hours hold an approval");
  await channels.notify(teamId, [ownerId], { ...notice, audience: "urgent" });
  assert.equal(repliesTo(555).length, 1, "urgent goes in quiet hours too");
  assert.equal(await channels.wantsEmail(teamId, ownerId, "approval"), false);
  assert.equal(await channels.wantsEmail(teamId, ownerId, "urgent"), true);
  assert.equal(
    await channels.wantsEmail(teamId, ownerId, "warning"),
    false,
    "quiet hours hold a warning email too",
  );
  assert.equal(
    await channels.wantsEmail(teamId, ownerId, "warning", new Date(now.getTime() + 3 * 3600_000)),
    true,
    "after quiet hours, warnings come by email as chosen",
  );

  // Over midnight, and in the person's own time zone.
  const night = cleanPrefs({ quietFrom: "22:00", quietTo: "07:00", timeZone: "Africa/Freetown" });
  assert.equal(inQuietHours(night, new Date("2026-11-14T23:30:00Z")), true);
  assert.equal(inQuietHours(night, new Date("2026-11-14T12:00:00Z")), false);
  const sydney = cleanPrefs({ quietFrom: "22:00", quietTo: "07:00", timeZone: "Australia/Sydney" });
  assert.equal(inQuietHours(sydney, new Date("2026-11-14T12:00:00Z")), true, "23:00 in Sydney");
  // Nonsense is cleaned, not stored.
  const junk = cleanPrefs({
    urgent: ["sms", "telegram"],
    quietFrom: "25:00",
    timeZone: "Mars/Base",
  });
  assert.deepEqual(junk.urgent, ["telegram"]);
  assert.equal(junk.quietFrom, null);
  assert.equal(junk.timeZone, "UTC");
  await inject(ownerCookie, "PUT", `/api/teams/${teamId}/ops/notify`, {});
});

test("an alert from the watch reaches the linked chat as well as email", async () => {
  const alert = {
    id: "opz_test",
    teamId,
    checkId: null,
    severity: "urgent",
    title: "shop on production does not answer",
    detail: "no answer: timed out",
    openedAt: new Date().toISOString(),
    closedAt: null,
    closedHow: null,
    acknowledgedBy: null,
    acknowledgedAt: null,
    silencedUntil: null,
    silencedBy: null,
    escalation: 0,
    notifiedAt: null,
  };
  server.watch.events?.({ kind: "alert_opened", teamId, alert, to: [ownerId] });
  for (let i = 0; i < 50 && repliesTo(555).length === 0; i += 1)
    await new Promise((resolve) => setTimeout(resolve, 20));
  const text = repliesTo(555)[0] ?? "";
  assert.match(text, /^Down: shop on production does not answer/);
  assert.match(text, /What the check saw: no answer: timed out/);
  assert.match(text, /https:\/\/zelyq\.example\/ops#status/);
});

test("asked for it, Ops messages the person in their own chat, and only them", async () => {
  const action = OPS_ACTIONS.find((row) => row.name === "message_me");
  assert.ok(action, "Ops has a way to send a message");
  const emails: Array<{ to: string[]; subject: string; text: string }> = [];
  let mailReady = true;
  const ask = (askedBy: string | null, inputs: Record<string, unknown>) =>
    action.run(
      {
        teamId,
        jobId: askedBy ? "opj_test" : null,
        services: {
          store: {
            ops: { jobs: { findById: async () => ({ askedBy }) } },
            users: { findById: (id: string) => store.users.findById(id) },
          },
          channels,
          mail: {
            configured: async () => mailReady,
            send: async (message: { to: string[]; subject: string; text: string }) => {
              emails.push(message);
              return { sent: message.to.length, failed: [] };
            },
          },
        },
      } as never,
      action.input.parse(inputs),
    );

  // The owner linked Telegram above: it goes to their chat, quiet hours or not.
  const done = await ask(ownerId, {
    message: "crowpus is up; last deploy 2 hours ago.",
    where: "telegram",
  });
  assert.equal(done.ok, true, done.summary);
  assert.match(done.summary, /Telegram/);
  const last = sent("sendMessage").at(-1);
  assert.equal(String(last?.body.chat_id), "555");
  assert.match(String(last?.body.text), /crowpus is up/);

  // Someone who never linked: told plainly what to press, nothing sent.
  const before = sent("sendMessage").length;
  const unlinked = await ask(viewerId, { message: "hello", where: "telegram" });
  assert.equal(unlinked.ok, false);
  assert.match(unlinked.summary, /Link my Telegram/);
  assert.equal(sent("sendMessage").length, before);

  // "Email me the same": to the address of their own account, nobody else's.
  const mailed = await ask(viewerId, { message: "crowpus is up.", where: "email" });
  assert.equal(mailed.ok, true, mailed.summary);
  assert.deepEqual(emails.at(-1)?.to, ["viewer@example.com"]);
  assert.match(String(emails.at(-1)?.subject), /^Ops: crowpus is up/);
  // No chat linked and "any": email instead.
  const fallback = await ask(viewerId, { message: "the deploy finished." });
  assert.equal(fallback.ok, true, fallback.summary);
  assert.match(fallback.summary, /email/);
  assert.equal(emails.length, 2);
  // Email not set up: said plainly, with where to set it up.
  mailReady = false;
  const unset = await ask(viewerId, { message: "x", where: "email" });
  assert.equal(unset.ok, false);
  assert.match(unset.summary, /Settings → Email/);

  // Not from a conversation with a person (an outside agent): nobody to send to.
  const nobody = await ask(null, { message: "hello" });
  assert.equal(nobody.ok, false);
});

test("Slack: found by email, the code goes to their DMs and is typed back; wrong codes run out", async () => {
  const connect = await connectService(ownerCookie, teamId, "slack", SLACK_TOKEN);
  assert.equal(connect.statusCode, 200, connect.body);
  assert.ok(!connect.body.includes(SLACK_TOKEN));
  // The team channel is chosen in Ops → Alerts.
  const viewerChat = await inject(
    viewerCookie,
    "PUT",
    `/api/teams/${teamId}/ops/channels/slack/team-chat`,
    { teamChat: "#ops" },
  );
  assert.equal(viewerChat.statusCode, 403);
  const chat = await inject(
    ownerCookie,
    "PUT",
    `/api/teams/${teamId}/ops/channels/slack/team-chat`,
    {
      teamChat: "#ops",
    },
  );
  assert.equal(chat.statusCode, 200, chat.body);
  assert.equal(
    chat.json().channels.find((row: { kind: string }) => row.kind === "slack").teamChat,
    "#ops",
  );

  // The owner's email is not in that Slack: said plainly.
  const missing = await inject(ownerCookie, "POST", `/api/teams/${teamId}/ops/channels/slack/link`);
  assert.equal(missing.statusCode, 400);
  assert.match(
    missing.body,
    /Nobody in Acme uses owner@example.com.*Enter the email your Slack account uses/,
  );
  // So they say which one it uses: the code goes to that Slack account's own messages.
  const chosen = await inject(ownerCookie, "POST", `/api/teams/${teamId}/ops/channels/slack/link`, {
    slackEmail: "Viewer@Example.com",
  });
  assert.equal(chosen.statusCode, 200, chosen.body);
  assert.match(chosen.json().words, /viewer@example.com/);
  const bad = await inject(ownerCookie, "POST", `/api/teams/${teamId}/ops/channels/slack/link`, {
    slackEmail: "not an email",
  });
  assert.equal(bad.statusCode, 400);

  const start = await inject(viewerCookie, "POST", `/api/teams/${teamId}/ops/channels/slack/link`);
  assert.equal(start.statusCode, 200, start.body);
  assert.equal(start.json().code, null, "the code is not shown in Zelyq: it goes to Slack");
  const dm = sent("chat.postMessage")
    .filter((call) => call.body.channel === "U77")
    .at(-1);
  const code = /Your Zelyq code: (\w+)/.exec(String(dm?.body.text))?.[1] as string;
  assert.ok(code);

  // Someone else typing it in their own session links nothing.
  const stolen = await inject(
    ownerCookie,
    "POST",
    `/api/teams/${teamId}/ops/channels/slack/confirm`,
    {
      code,
    },
  );
  assert.equal(stolen.statusCode, 400);

  const wrong = await inject(
    viewerCookie,
    "POST",
    `/api/teams/${teamId}/ops/channels/slack/confirm`,
    {
      code: "ZZZZZZZZ",
    },
  );
  assert.equal(wrong.statusCode, 400);
  const right = await inject(
    viewerCookie,
    "POST",
    `/api/teams/${teamId}/ops/channels/slack/confirm`,
    {
      code: code.toLowerCase(),
    },
  );
  assert.equal(right.statusCode, 200, right.body);
  const mine = right.json().links;
  assert.deepEqual(
    mine.map((link: { kind: string; label: string }) => `${link.kind} ${link.label}`),
    ["slack @vee"],
    "a viewer sees only their own links",
  );
  const again = await inject(
    viewerCookie,
    "POST",
    `/api/teams/${teamId}/ops/channels/slack/confirm`,
    {
      code,
    },
  );
  assert.equal(again.statusCode, 400, "used once only");

  // Five wrong tries and even the right code no longer works.
  await inject(viewerCookie, "POST", `/api/teams/${teamId}/ops/channels/slack/link`);
  const fresh = /Your Zelyq code: (\w+)/.exec(
    String(sent("chat.postMessage").at(-1)?.body.text),
  )?.[1] as string;
  for (let i = 0; i < 5; i += 1)
    await inject(viewerCookie, "POST", `/api/teams/${teamId}/ops/channels/slack/confirm`, {
      code: `WRONG${i}XX`,
    });
  const tooLate = await inject(
    viewerCookie,
    "POST",
    `/api/teams/${teamId}/ops/channels/slack/confirm`,
    {
      code: fresh,
    },
  );
  assert.equal(tooLate.statusCode, 400);
  assert.match(tooLate.body, /Too many wrong codes/);

  // A team-wide alert goes to the team's channel, once.
  calls.length = 0;
  await channels.notify(teamId, [], {
    audience: "urgent",
    title: "Down: x",
    lines: [],
    link: null,
    teamWide: true,
  });
  assert.deepEqual(
    sent("chat.postMessage").map((call) => call.body.channel),
    ["#ops"],
  );
});

test("Discord takes only a Discord webhook address, and never pings anyone", async () => {
  for (const address of [
    "http://discord.com/api/webhooks/42/abc",
    "https://discord.com.evil.example/api/webhooks/42/abc",
    "https://127.0.0.1/api/webhooks/42/abc",
    "https://discord.com:8443/api/webhooks/42/abc",
    "https://user:pw@discord.com/api/webhooks/42/abc",
    "https://discord.com/api/users/@me",
    "not even an address",
  ]) {
    assert.throws(() => discordWebhook(address), /not a Discord webhook/, address);
  }
  const done = await connectService(ownerCookie, teamId, "discord", WEBHOOK);
  assert.equal(done.statusCode, 200, done.body);
  assert.ok(!done.body.includes("standin-webhook-token"));
  calls.length = 0;
  await channels.notify(teamId, [], {
    audience: "warning",
    title: "Warning: @everyone look",
    lines: [],
    link: null,
    teamWide: true,
  });
  const post = calls.find((call) => call.url.startsWith(WEBHOOK));
  assert.ok(post);
  assert.deepEqual(post.body.allowed_mentions, { parse: [] });
});

test("the team's channel hears what an admin chose for it, and shows as the team's channel", async () => {
  const view = (await inject(ownerCookie, "GET", `/api/teams/${teamId}/ops/channels`)).json();
  const discord = view.channels.find((row: { kind: string }) => row.kind === "discord");
  assert.deepEqual(discord.teamAudiences, ["urgent", "warning"]);
  assert.equal(
    view.channels.find((row: { kind: string }) => row.kind === "telegram")?.teamAudiences ?? null,
    null,
  );
  // Warnings off: a warning no longer goes there; urgent still does.
  const set = await inject(
    ownerCookie,
    "PUT",
    `/api/teams/${teamId}/ops/channels/discord/team-audiences`,
    { audiences: ["urgent"] },
  );
  assert.equal(set.statusCode, 200, set.body);
  calls.length = 0;
  const notice = { title: "x", lines: [], link: null, teamWide: true };
  await channels.notify(teamId, [], { ...notice, audience: "warning" });
  assert.ok(!calls.some((call) => call.url.startsWith(WEBHOOK)));
  await channels.notify(teamId, [], { ...notice, audience: "urgent" });
  assert.ok(calls.some((call) => call.url.startsWith(WEBHOOK)));
  // Only an admin chooses, and a service with no team place has nothing to choose.
  const asViewer = await inject(
    viewerCookie,
    "PUT",
    `/api/teams/${teamId}/ops/channels/discord/team-audiences`,
    { audiences: [] },
  );
  assert.equal(asViewer.statusCode, 403);
  const telegram = await inject(
    ownerCookie,
    "PUT",
    `/api/teams/${teamId}/ops/channels/telegram/team-audiences`,
    { audiences: ["urgent"] },
  );
  assert.equal(telegram.statusCode, 400);
});

test("a person who leaves the team loses their links; disconnecting forgets them all", async () => {
  assert.ok(
    (await store.ops.channelLinks.listForTeam(teamId)).some((link) => link.userId === viewerId),
  );
  const members = await inject(ownerCookie, "GET", `/api/teams/${teamId}/members`);
  const viewerMember = members
    .json()
    .members.find((member: { userId: string }) => member.userId === viewerId);
  assert.ok(viewerMember);
  const removed = await inject(ownerCookie, "DELETE", `/api/teams/${teamId}/members/${viewerId}`);
  assert.equal(removed.statusCode < 300, true, removed.body);
  calls.length = 0;
  await channels.notify(teamId, [viewerId], {
    audience: "urgent",
    title: "Down: x",
    lines: [],
    link: null,
    teamWide: false,
  });
  assert.equal(sent("chat.postMessage").length, 0, "nothing to a person who left");
  assert.ok(
    !(await store.ops.channelLinks.listForTeam(teamId)).some((link) => link.userId === viewerId),
  );

  const off = await inject(ownerCookie, "DELETE", `/api/teams/${teamId}/services/telegram`);
  assert.equal(off.statusCode, 200, off.body);
  assert.ok(!(await store.ops.channelLinks.listForTeam(teamId)).some((l) => l.kind === "telegram"));
  assert.equal(await store.ops.channels.find(teamId, "telegram"), null);
});

test("a token pasted in Ops → Alerts before becomes the team's connection in Integrations, once", async () => {
  const otherId = (await store.users.findByEmail("other@example.com"))?.id as string;
  // How it was saved before: Ops kept its own copy.
  await channels.connect(otherTeamId, "discord", { webhook: WEBHOOK }, otherId);
  assert.equal((await channels.withOwnSecret()).length, 1);
  assert.equal(await server.connectors.isConnected(otherTeamId, "discord"), false);

  await server.moveChannelTokens();
  assert.equal(await server.connectors.isConnected(otherTeamId, "discord"), true);
  assert.equal((await channels.withOwnSecret()).length, 0, "Ops forgot its copy");
  await server.moveChannelTokens();
  assert.equal((await channels.withOwnSecret()).length, 0, "nothing moves twice");

  // Still delivered, with the token Integrations keeps.
  calls.length = 0;
  await channels.notify(otherTeamId, [], {
    audience: "urgent",
    title: "Down: shop",
    lines: [],
    link: null,
    teamWide: true,
  });
  assert.equal(
    calls.filter((call) => call.url.startsWith("https://discord.com/api/webhooks/42/")).length,
    1,
  );
});

test("the build agent messages the person it works for, and a finished turn tells them when they chose that", async () => {
  // Telegram again for the team, and the owner's own chat linked.
  assert.equal((await connectService(ownerCookie, teamId, "telegram", TOKEN)).statusCode, 200);
  const none = await inject(ownerCookie, "GET", `/api/teams/${teamId}/notify/places`);
  assert.deepEqual(none.json(), { chats: [], email: false }, "nowhere yet: no option shown");
  const start = await inject(
    ownerCookie,
    "POST",
    `/api/teams/${teamId}/ops/channels/telegram/link`,
  );
  incoming(`/start ${start.json().code}`, 4242);
  await pollNow();
  const places = await inject(ownerCookie, "GET", `/api/teams/${teamId}/notify/places`);
  assert.deepEqual(places.json(), { chats: ["telegram"], email: false });
  const viewerPlaces = await inject(viewerCookie, "GET", `/api/teams/${teamId}/notify/places`);
  assert.notEqual(viewerPlaces.statusCode, 200, "someone who left the team learns nothing");

  const project = (
    await inject(ownerCookie, "POST", "/api/projects", { name: "Shop", teamId })
  ).json().project as { id: string };
  const grant = server.previewGrants.mint(`ses_notify_${project.id}`, project.id, ownerId);
  const agent = (path: string, payload?: unknown) =>
    server.app.inject({
      method: payload === undefined ? "GET" : "POST",
      url: `/api/internal/connections/${path}`,
      headers: { "x-zelyq-preview-bridge": grant },
      ...(payload === undefined ? {} : { payload: payload as never }),
    });

  const overview = await agent("overview");
  assert.equal(overview.statusCode, 200, overview.body);
  assert.deepEqual(overview.json().notify, { chats: ["telegram"], email: false });

  calls.length = 0;
  const said = await agent("message-me", {
    message: "The shop is live at shop.example",
    where: "any",
  });
  assert.equal(said.statusCode, 200, said.body);
  assert.deepEqual(said.json(), { ok: true, summary: "Sent to your Telegram." });
  assert.equal(repliesTo(4242).length, 1);
  assert.match(repliesTo(4242)[0] ?? "", /Shop: The shop is live/);
  const slack = await agent("message-me", { message: "x", where: "slack" });
  assert.equal(slack.json().ok, false, "not linked there: said, not sent elsewhere");
  const nobody = await server.app.inject({
    method: "POST",
    url: "/api/internal/connections/message-me",
    headers: { "x-zelyq-preview-bridge": "made-up" },
    payload: { message: "hi" },
  });
  assert.equal(nobody.statusCode, 401);

  // "Notify me when done": how the turn ended, its first words and where to look.
  calls.length = 0;
  await server.chatGateway.notifyDone?.({
    userId: ownerId,
    projectId: project.id,
    outcome: "done",
    reply: "Added the checkout page.\n\nIt takes cards and sends a receipt.",
  });
  const done = repliesTo(4242).at(-1) ?? "";
  assert.match(done, /Shop: the agent is done/);
  assert.match(done, /Added the checkout page\. It takes cards/);
  assert.match(done, new RegExp(`https://zelyq\\.example/projects/${project.id}`));
  await server.chatGateway.notifyDone?.({
    userId: ownerId,
    projectId: project.id,
    outcome: "stopped",
    reply: "",
  });
  assert.match(repliesTo(4242).at(-1) ?? "", /Shop: the agent was stopped/);
});

test("Integrations and Ops never disagree for long: a missing Ops record is repaired, and one bot stays with one team", async () => {
  // Telegram is connected for the team (earlier test). Ops loses its record, as when its
  // write failed: the bot is still the team's in Integrations.
  const row = await store.ops.channels.find(teamId, "telegram");
  assert.ok(row);
  await store.ops.channels.remove(row.id);
  const otherCookie = await login("other@example.com");
  const stolen = await connectService(otherCookie, otherTeamId, "telegram", TOKEN);
  assert.equal(stolen.statusCode, 400, "Integrations alone is enough to refuse the same bot");
  assert.match(stolen.body, /already connected to another team/);

  await server.moveChannelTokens();
  const back = await store.ops.channels.find(teamId, "telegram");
  assert.equal(back?.name, "@zelyq_test_bot", "Ops took the connection on again at start");
});

test("the build agent cannot flood the person with messages", async () => {
  const project = (
    await inject(ownerCookie, "POST", "/api/projects", { name: "Flood", teamId })
  ).json().project as { id: string };
  const grant = server.previewGrants.mint(`ses_flood_${project.id}`, project.id, ownerId);
  const send = () =>
    server.app.inject({
      method: "POST",
      url: "/api/internal/connections/message-me",
      headers: { "x-zelyq-preview-bridge": grant },
      payload: { message: "again" },
    });
  // Five to one person in ten minutes (two went in the test before), then a plain refusal.
  const answers: number[] = [];
  for (let i = 0; i < 4; i += 1) answers.push((await send()).statusCode);
  assert.deepEqual(answers, [200, 200, 200, 400]);
  const last = await send();
  assert.equal(last.statusCode, 400);
  assert.match(last.body, /last ten minutes/);
});
