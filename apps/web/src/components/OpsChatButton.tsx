import { useQuery } from "@tanstack/react-query";
import { roleAtLeast } from "@zelyq/core";
import { ArrowUpRight, Bot } from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { useActiveTeam } from "../hooks/useActiveTeam";
import { useOpsJob } from "../hooks/useOpsJob";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import { teamKey, teamPaths } from "../lib/routes";
import { Drawer, Pressable, Spinner } from "./ui";

// The conversation itself is the Ops page's; loaded the first time the panel opens.
const OpsTalk = lazy(async () => ({ default: (await import("../pages/OpsPage")).TalkTab }));

const OPEN_KEY = "zelyq.ops.panel";

function readOpen(): boolean {
  try {
    return sessionStorage.getItem(OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * Ops from anywhere: a button at the bottom right of every team page opens the conversation
 * beside the page, so a person talks to Ops while they move around Zelyq. It stays open from
 * page to page (this tab), shows the same conversation as the Ops page, and Ops keeps working
 * on the server whatever the page does.
 */
export function OpsChatButton() {
  const { team } = useActiveTeam();
  const { pathname } = useLocation();
  const teamId = team?.id ?? "";
  const canTalk = team ? roleAtLeast(team.role, "editor") : false;
  const engineer = useQuery({
    queryKey: ["ops", teamId],
    queryFn: () => api.ops.get(teamId),
    enabled: Boolean(teamId) && canTalk,
    staleTime: 60_000,
  });
  const status = engineer.data?.engineer;
  const [open, setOpen] = useState(readOpen);
  const [jobId] = useOpsJob(teamId);
  // A dot while the open conversation is still being worked on.
  const job = useQuery({
    queryKey: ["ops-job", teamId, jobId],
    queryFn: () => api.ops.job(teamId, jobId as string),
    enabled: Boolean(teamId && jobId && status),
    refetchInterval: (query) => {
      const data = query.state.data?.job;
      return data?.working ? 4000 : false;
    },
  });
  const working = Boolean(job.data?.job.working);

  useEffect(() => {
    try {
      sessionStorage.setItem(OPEN_KEY, open ? "1" : "0");
    } catch {
      // Without storage it closes on the next page.
    }
  }, [open]);

  // Not set up, not allowed to talk, or on the Ops page itself (it has the conversation).
  const onOpsPage = /\/ops\/?$/.test(pathname);
  if (!team || !canTalk || !status || onOpsPage) return null;

  return (
    <>
      {!open && (
        <Pressable
          type="button"
          onClick={() => setOpen(true)}
          aria-label={t("Talk to Ops")}
          title={t("Talk to Ops")}
          className="fixed right-5 bottom-20 z-30 inline-flex items-center gap-2 rounded-full border border-border-default bg-surface py-2.5 pr-4 pl-3 text-sm font-medium text-fg shadow-dialog transition-transform hover:-translate-y-0.5 hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent"
        >
          <span className="relative inline-flex">
            <Bot size={18} aria-hidden />
            {working && (
              <span
                className="absolute -top-0.5 -right-0.5 size-2 animate-pulse rounded-full bg-primary"
                aria-hidden
              />
            )}
          </span>
          {t("Ops")}
          {working && <span className="sr-only">{t("Ops is working…")}</span>}
        </Pressable>
      )}
      <Drawer
        open={open}
        onOpenChange={setOpen}
        modal={false}
        title={
          <span className="flex items-center gap-2">
            <Bot size={18} aria-hidden /> {t("Ops")}
          </span>
        }
        description={
          <Link
            to={teamPaths(teamKey(team)).ops}
            className="inline-flex items-center gap-1 text-xs text-fg-muted underline-offset-2 hover:text-fg hover:underline"
          >
            {t("Open the Ops page")} <ArrowUpRight size={11} aria-hidden />
          </Link>
        }
      >
        <div className="flex h-full min-h-0 flex-col p-3">
          <Suspense fallback={<Spinner />}>
            <OpsTalk teamId={teamId} canTalk={canTalk} paused={status.paused} compact />
          </Suspense>
        </div>
      </Drawer>
    </>
  );
}
