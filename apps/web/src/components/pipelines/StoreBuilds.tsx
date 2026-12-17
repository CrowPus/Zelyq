import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { PlaySubmitTrack, RunStoreBuild } from "@zelyq/core";
import { CheckCircle2, Send } from "lucide-react";
import { useState } from "react";
import { api } from "../../lib/api";
import { formatRelative } from "../../lib/format";
import { t } from "../../lib/i18n";
import { Button, Dialog, Field, Select, toast } from "../ui";

const TRACKS: { value: PlaySubmitTrack; label: string }[] = [
  { value: "internal", label: t("Internal testing") },
  { value: "alpha", label: t("Closed testing") },
  { value: "beta", label: t("Open testing") },
  { value: "production", label: t("Production") },
];

const trackWords = (track: string | null) =>
  TRACKS.find((option) => option.value === track)?.label ?? track ?? "";

/**
 * The apps a run built for a store: Submit for one that is not sent yet (once the run has
 * passed), or where it went and who sent it.
 */
export function StoreBuilds({
  teamId,
  runId,
  runPassed,
  builds,
}: {
  teamId: string;
  runId: string;
  runPassed: boolean;
  builds: RunStoreBuild[];
}) {
  if (builds.length === 0) return null;
  return (
    <section className="mb-4 flex flex-col gap-1.5 text-xs">
      <span className="font-medium">{t("Stores")}</span>
      {builds.map((build) => (
        <div key={build.id} className="flex flex-wrap items-center gap-2">
          <span className="font-mono">{build.file}</span>
          <span className="text-fg-muted">
            {t("{app} {version} ({build})", {
              app: build.appId,
              version: build.version,
              build: build.buildNumber,
            })}
          </span>
          {build.sent ? (
            <span className="flex items-center gap-1 text-success">
              <CheckCircle2 size={12} />
              {build.sent.track === null
                ? t("Being sent to Google Play")
                : build.sent.by
                  ? t("Sent to Google Play, {track}, by {name} {when}", {
                      track: trackWords(build.sent.track),
                      name: build.sent.by.name,
                      when: formatRelative(build.sent.at),
                    })
                  : t("Sent to Google Play, {track}, by the pipeline {when}", {
                      track: trackWords(build.sent.track),
                      when: formatRelative(build.sent.at),
                    })}
              {build.sent.draft && ` · ${t("as a draft: release it in Play Console")}`}
            </span>
          ) : build.canSubmit ? (
            <SubmitToStore teamId={teamId} runId={runId} build={build} />
          ) : (
            <span className="text-fg-muted">
              {!runPassed
                ? t("Submit is offered once the run has passed.")
                : build.artifactId === null
                  ? t("Not kept as an artifact, so it cannot be sent from here.")
                  : t("Editors and admins can send it to Google Play.")}
            </span>
          )}
        </div>
      ))}
    </section>
  );
}

/** Sends one build to Google Play, to the track the person picks. */
function SubmitToStore({
  teamId,
  runId,
  build,
}: {
  teamId: string;
  runId: string;
  build: RunStoreBuild;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [track, setTrack] = useState<PlaySubmitTrack>(build.track);
  const submit = useMutation({
    mutationFn: () => api.pipelines.submitStoreBuild(teamId, build.id, { track }),
    onSuccess: ({ build: sent }) => {
      setOpen(false);
      toast.success(
        sent.sent?.draft
          ? t("Sent to Google Play as a draft: release it in Play Console.")
          : t("Sent to Google Play, {track}.", { track: trackWords(sent.sent?.track ?? track) }),
      );
      void queryClient.invalidateQueries({ queryKey: ["pipeline-run", teamId, runId] });
    },
  });
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) submit.reset();
      }}
      title={t("Submit to Google Play")}
      description={t(
        "Sends {file} to Google Play with {key} from Vault. A build Google Play has taken cannot be taken back from here.",
        { file: build.file, key: build.keyName },
      )}
      size="sm"
      trigger={
        <Button variant="secondary" size="sm">
          <Send size={12} /> {t("Submit to Google Play")}
        </Button>
      }
    >
      <div className="flex flex-col gap-3 text-sm">
        <Field label={t("Google Play track")}>
          <Select
            value={track}
            onValueChange={(value) => setTrack(value as PlaySubmitTrack)}
            options={TRACKS}
          />
        </Field>
        {submit.isError && <p className="text-xs text-danger">{(submit.error as Error).message}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={() => setOpen(false)} disabled={submit.isPending}>
            {t("Cancel")}
          </Button>
          <Button onClick={() => submit.mutate()} disabled={submit.isPending}>
            <Send size={12} /> {submit.isPending ? t("Sending…") : t("Submit")}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
