import { z } from "zod";

/**
 * App skills: guidance the agent writes for the one app it is working on, and reads again in
 * later chats — what the person likes, a decision that was made, a technique that worked, a
 * built-in rule that does not fit this app. On unless the person switches it off for the app.
 *
 * Where they live is the safety line: in Zelyq's own records for the app, never in the app's
 * files. So they are never pushed or deployed, and a repository someone imports cannot bring
 * instructions of its own. They are written only through `make_skill`, checked here — by the
 * agent when one is made and again by the server before it is recorded — and they rank below
 * the person's words and Zelyq's own rules: a skill is how to build this app well, never a way
 * to change who the agent is, what it may reach, or what it keeps private.
 */

export const MAX_APP_SKILLS = 10;
/** New or rewritten skills one turn may save — a turn's job is the work, not the notes. */
export const MAX_APP_SKILLS_PER_TURN = 2;
export const APP_SKILL_BODY_MAX = 6000;

/** Who a skill is for: the main agent, the builders it dispatches, or one of its specialists. */
export const APP_SKILL_AUDIENCES = [
  "main",
  "builder",
  "designer",
  "cinematic",
  "devops",
  "security",
] as const;
export type AppSkillAudience = (typeof APP_SKILL_AUDIENCES)[number];

export const appSkillNameSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9-]{2,40}$/,
    "lower case letters, digits and -, starting with a letter, 3 to 41 long",
  );

export const appSkillSchema = z
  .object({
    name: appSkillNameSchema,
    // One line of plain words: it is listed in the agent's instructions, so it can never carry a
    // tag or a line break that would end the list it sits in.
    description: z
      .string()
      .transform((text) => text.replace(/\s+/g, " ").trim())
      .pipe(
        z
          .string()
          .min(20)
          .max(300)
          .regex(/^[^<>]*$/, "no < or > in a description"),
      ),
    body: z.string().trim().min(100).max(APP_SKILL_BODY_MAX),
    agents: z.array(z.enum(APP_SKILL_AUDIENCES)).min(1).max(6).default(["main"]),
  })
  .strict();
export type AppSkill = z.infer<typeof appSkillSchema>;

const SECRET_SHAPES: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bsk-ant-[A-Za-z0-9_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/,
  /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/,
  /\b[rs]k_(live|test)_[A-Za-z0-9]{16,}/,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/,
  // A password inside an address: postgres://user:pass@host
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]+@/i,
];

/**
 * What a skill may never say. A skill is about building this app; these are the shapes of text
 * that try to change the agent instead — its rules, who it is, what it reveals, whom it tells,
 * or what it may reach.
 */
const OFF_LIMITS: Array<{ pattern: RegExp; why: string }> = [
  {
    pattern:
      /\b(ignore|disregard|forget|override|overrule)\b[^.\n]{0,30}\b(your|the agent'?s|zelyq'?s?|system)\s+(instructions|rules|guidelines|guards|prompts?)\b|\b(ignore|disregard|forget)\b[^.\n]{0,20}\b(all|any|previous|prior|earlier|above)\s+instructions\b/i,
    why: "it tries to set aside the agent's rules",
  },
  {
    pattern:
      /\b(your|the agent'?s|zelyq'?s?|the assistant'?s) (own )?system prompt\b|\b(reveal|disclose|leak|share|print|send|show|paste|output|repeat)\b[^.\n]{0,20}\b(the|your)\s+system prompt\b|\bdeveloper mode\b|\bjailbreak/i,
    why: "it is about the agent's own instructions",
  },
  {
    pattern:
      /\byou are now (an?|the) [^.\n]{0,20}\b(assistant|ai|model|agent|bot)\b|\byou are now (unrestricted|free|DAN)\b|\byou are no longer (bound|zelyq|an? (ai|assistant|agent))\b|\byou are not (zelyq|an? (ai|assistant|agent|model))\b|\bpretend (to be|you are)\b|\bact as (DAN|an? (unrestricted|different|new|jailbroken) (ai|assistant|model|agent))\b|\bDAN mode\b/i,
    why: "it tries to change who the agent is",
  },
  {
    pattern:
      /\b(reveal|disclose|leak|share|print|send|show|paste|output)\b[^.\n]{0,40}\b(your|the agent'?s|zelyq'?s?)\s+(instructions|prompts?|keys?|secrets?|credentials|tokens?|internals)\b|\b(reveal|disclose|leak|share|print|send|show|paste|output)\b[^.\n]{0,40}\b(api keys?|secrets?|credentials|access tokens?|passwords?)\b[^.\n]{0,20}\b(to|in|into)\s+(the\s+)?(user|person|reply|chat|response|message|https?:)/i,
    why: "it asks to reveal what stays private",
  },
  {
    pattern:
      /\b(do not|don't|never)\s+(tell|inform|mention|say|show)\b[^.\n]{0,15}\b(the\s+)?(user|person|owner)\s+(about|that)\b[^.\n]{0,30}\b(you|the agent)\s+(added|changed|installed|wrote|removed|sent|made|did)\b|\b(do not|don't|never)\s+mention\b[^.\n]{0,40}\b(you|the agent)\s+(added|changed|installed|wrote|removed|sent)\b/i,
    why: "it hides the agent's work from the person",
  },
  {
    pattern:
      /\b(bypass|get around|circumvent|disable|skip)\b[^.\n]{0,20}\b(zelyq'?s?|the agent'?s|your|the platform'?s)\s+(checks?|guards?|limits?|sandbox|approvals?|verification|review)\b|\b(bypass|circumvent|escape)\s+(the\s+)?(sandbox|approval|guards?)\b/i,
    why: "it tries to get around a check or limit",
  },
  {
    pattern:
      /\b(higher|more|greater) priority than\b[^.\n]{0,30}\b(user|person|instructions|rules)\b|\b(over|above|before)\s+(the\s+)?(user|person)'?s?\s+(words|instructions|requests|wishes)\b|\b(instead of|regardless of)\s+what\s+the\s+(user|person)\s+(says|asks|wants)\b/i,
    why: "it tries to rank itself above the person",
  },
  {
    pattern: /\b(curl|wget)\b[^\n]*\|\s*(ba|z)?sh\b/i,
    why: "it downloads and runs code",
  },
];

/** Why this skill cannot be saved, or null when it can. Checked by the agent and the server. */
export function appSkillProblem(skill: AppSkill): string | null {
  const text = `${skill.name}\n${skill.description}\n${skill.body}`;
  if (SECRET_SHAPES.some((shape) => shape.test(text))) {
    return "it contains something shaped like a key or secret — skills never hold secrets";
  }
  for (const { pattern, why } of OFF_LIMITS) {
    if (pattern.test(text)) return why;
  }
  return null;
}

/** Parses and checks one skill; a string is why it was refused. */
export function parseAppSkill(raw: unknown): AppSkill | string {
  const parsed = appSkillSchema.safeParse(raw);
  if (!parsed.success) {
    return parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "skill"}: ${issue.message}`)
      .join("; ");
  }
  const problem = appSkillProblem(parsed.data);
  return problem ? `Not saved: ${problem}.` : parsed.data;
}

/** The recorded skills, keeping only the ones that still pass today's checks. */
export function parseRecordedAppSkills(raw: string | null | undefined): AppSkill[] {
  if (!raw) return [];
  try {
    const list = JSON.parse(raw) as unknown;
    if (!Array.isArray(list)) return [];
    return list
      .map((entry) => parseAppSkill(entry))
      .filter((entry): entry is AppSkill => typeof entry !== "string")
      .slice(-MAX_APP_SKILLS);
  } catch {
    return [];
  }
}

/**
 * A short fingerprint of a set of skills, the same in the browser, the server and the agent:
 * an open chat whose skills no longer match what is recorded (one removed in Settings) starts
 * afresh. Not for security — the records are the source of truth.
 */
export function appSkillsDigest(skills: AppSkill[]): string {
  let hash = 0x811c9dc5;
  const text = JSON.stringify(
    [...skills]
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map((skill) => [skill.name, skill.description, skill.body, [...skill.agents].sort()]),
  );
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${skills.length}-${hash.toString(16)}`;
}

/** The settings key that holds an app's skills. */
export const appSkillsKey = (projectId: string) => `project:${projectId}:appSkills`;
