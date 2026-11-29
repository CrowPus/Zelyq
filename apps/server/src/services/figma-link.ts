/**
 * Parse a `/figma <share-link>` composer message (proposal 068).
 *
 * A Figma share link looks like
 *   https://www.figma.com/design/<fileKey>/<name>?node-id=1-23&t=…
 * (`/file/` and `/proto/` also appear). `node-id` uses `1-23` in newer links
 * and `1%3A23` in older ones; the API wants `1:23`.
 *
 * `null`      — not a `/figma` command.
 * `{ error }` — it is, but the link is missing or unusable.
 * `{ fileKey, nodeId, rest }` — good; `rest` is any extra text the user added.
 */
export function parseFigmaLink(
  text: string,
): { fileKey: string; nodeId: string; rest: string } | { error: string } | null {
  const trimmed = text.trimStart();
  if (!/^\/figma(\s|$)/i.test(trimmed)) return null;

  const after = trimmed.replace(/^\/figma\s*/i, "");
  // The first word that is a figma.com link (word by word: a pattern over the whole text is
  // slow on a long run of "http://").
  let link: string | null = null;
  for (const word of after.split(/\s/)) {
    const at = word.search(/https?:\/\//i);
    const candidate = at === -1 ? "" : word.slice(at);
    if (/figma\.com\/\S/i.test(candidate)) {
      link = candidate;
      break;
    }
  }
  if (!link) {
    return {
      error:
        "/figma needs a Figma frame link — open the frame in Figma, Copy link, and paste it here.",
    };
  }

  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return { error: `That doesn't look like a URL: ${link}` };
  }

  const keyMatch = url.pathname.match(/\/(?:design|file|proto|board)\/([A-Za-z0-9]+)/);
  if (!keyMatch?.[1]) {
    return { error: "Couldn't find a file key in that link — use the frame's Copy link option." };
  }

  const rawNode = url.searchParams.get("node-id");
  if (!rawNode) {
    return {
      error:
        "That link has no node-id — select the frame in Figma first, then Copy link to that frame.",
    };
  }
  const nodeId = decodeURIComponent(rawNode).replace(/-/g, ":");

  const rest = (
    after.slice(0, after.indexOf(link)) + after.slice(after.indexOf(link) + link.length)
  )
    .replace(/\s+/g, " ")
    .trim();

  return { fileKey: keyMatch[1], nodeId, rest };
}
