import type { OpsChannelKind } from "@zelyq/core";
import type { Store } from "@zelyq/db";
import type { MailService } from "./mail.js";
import type { ChannelService } from "./ops/channels.js";

/**
 * A message to one person, never to anyone else: their own linked Telegram or Slack chat
 * (Ops → Alerts), or the email address of their Zelyq account. Ops' "message me", the build
 * agent's "message me" and "tell me when the agent is done" all go this way.
 */

export interface TellDeps {
  store: Store;
  channels: ChannelService;
  mail: Pick<MailService, "configured" | "send">;
}

export type TellWhere = "telegram" | "slack" | "email" | "any";

const NAME: Record<string, string> = { telegram: "Telegram", slack: "Slack", email: "email" };

/** Where this person can be told: their linked chats, and whether email works for them. */
export async function placesFor(
  deps: TellDeps,
  teamId: string,
  userId: string,
): Promise<{ chats: OpsChannelKind[]; email: boolean }> {
  const view = await deps.channels.view(teamId, userId, false);
  const connected = new Set(view.channels.map((row) => row.kind));
  const chats = [
    ...new Set(
      view.links
        .filter((link) => link.userId === userId && connected.has(link.kind))
        .map((link) => link.kind),
    ),
  ];
  const user = await deps.store.users.findById(userId);
  const email = Boolean(user?.email) && (await deps.mail.configured(teamId).catch(() => false));
  return { chats, email };
}

export async function tellPerson(
  deps: TellDeps,
  teamId: string,
  userId: string,
  input: {
    /** One line: what happened. */
    title: string;
    message: string;
    /** Where to look in Zelyq. */
    link?: string | null;
    where: TellWhere;
    /** Who it is from, at the end of an email ("Ops, your DevOps engineer in Zelyq"). */
    from: string;
  },
): Promise<{ ok: boolean; summary: string }> {
  const byEmail = async () => {
    if (!(await deps.mail.configured(teamId)))
      throw new Error(
        "Email is not set up yet: a team admin fills in Team settings → Email (or, for the whole server, a Zelyq admin in Settings → Email) and sends a test there.",
      );
    const user = await deps.store.users.findById(userId);
    if (!user?.email) throw new Error("Your account has no email address.");
    const result = await deps.mail.send(
      {
        to: [user.email],
        subject: input.title.slice(0, 120),
        text: `${input.message}${input.link ? `\n\n${input.link}` : ""}\n\n— ${input.from}`,
      },
      teamId,
    );
    if (result.sent === 0) throw new Error("The mail server did not take it; try again later.");
  };
  const byChat = (where: "telegram" | "slack" | "any") =>
    deps.channels.tellPerson(
      teamId,
      userId,
      { title: input.title, lines: [input.message], link: input.link ?? null },
      where,
    );
  const said = (went: string[]) => `Sent to your ${went.map((kind) => NAME[kind]).join(" and ")}.`;

  try {
    if (input.where === "email") {
      await byEmail();
      return { ok: true, summary: "Sent to your email." };
    }
    if (input.where !== "any") return { ok: true, summary: said(await byChat(input.where)) };
    // Any: each linked chat; email when none is linked.
    const went = await byChat("any").catch(() => [] as string[]);
    if (went.length > 0) return { ok: true, summary: said(went) };
    await byEmail();
    return { ok: true, summary: "Sent to your email (no chat is linked)." };
  } catch (error) {
    return { ok: false, summary: (error as Error).message };
  }
}
