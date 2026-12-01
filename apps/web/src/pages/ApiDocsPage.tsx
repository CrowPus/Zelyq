import { BookOpen } from "lucide-react";
import guide from "../../../../docs/oauth-apps.md?raw";
import { AppShell } from "../components/AppShell";
import { Markdown } from "../components/Markdown";
import { t } from "../lib/i18n";

/**
 * The developer guide for outside tools that connect to Zelyq (OAuth and the
 * public API): the repository's docs/oauth-apps.md, with this server's own
 * address in its examples. Written for developers, so it stays in English.
 */
export function ApiDocsPage() {
  const text = guide.replaceAll("https://zelyq.example", window.location.origin);
  return (
    <AppShell
      crumbs={[{ label: t("Docs"), to: "/docs" }, { label: t("Public API") }]}
      scope="global"
    >
      <div className="h-full min-h-0 overflow-y-auto">
        <article className="mx-auto max-w-3xl px-4 py-6 text-sm text-fg-secondary">
          <p className="mb-4 flex items-center gap-2 text-xs text-fg-muted">
            <BookOpen size={13} strokeWidth={1.75} />
            {t("For developers: connect your own tool to Zelyq.")}
          </p>
          <Markdown>{text}</Markdown>
        </article>
      </div>
    </AppShell>
  );
}
