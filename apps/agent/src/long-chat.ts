/**
 * A chat long enough to hurt. Production, 2026-12: thirteen Gemini turns read over 200k tokens a
 * step, and the one at about 340k drifted into a news article. Past this size every step is
 * slower and costs more, and the AI is likelier to lose its way, so the reply says so once and
 * points to New chat. `ZELYQ_LONG_CHAT_TOKENS` changes the size; 0 turns the note off.
 */
export function longChatThreshold(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.ZELYQ_LONG_CHAT_TOKENS;
  const value = raw === undefined || raw === "" ? Number.NaN : Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : 120_000;
}

export function longChatNote(promptTokens: number): string {
  const size = `${Math.round(promptTokens / 1000)}k`;
  return (
    `_This chat is long: the AI now reads about ${size} tokens on every step, which makes it ` +
    "slower and costlier, and likelier to lose its way. For the next piece of work, start a New " +
    "chat (top of the chat): the app, its README and skills carry over._"
  );
}
