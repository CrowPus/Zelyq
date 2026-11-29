import { useMutation, useQueryClient } from "@tanstack/react-query";
import { BookmarkPlus } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { t } from "../../lib/i18n";
import { vaultErrorMessage } from "../../lib/vault";
import { Button, Input, NativeSelect } from "../ui";

/**
 * "Remember this": a person tells Ops something to keep in mind (a wish), for the whole team or
 * for one app, environment or machine. Ops reads these before every job, and a person's word
 * beats its own conclusions. Used on the Memory tab's map and its list.
 */

export interface TeachTarget {
  /** "team", "app:shop", "environment:production", "machine:box". */
  scope: string;
  label: string;
}

/** A name as Ops' memory spells it: lower case, words joined by dashes. */
export function scopeName(name: string): string {
  return name
    .toLowerCase()
    .split(/[^a-z0-9._-]/)
    .filter(Boolean)
    .join("-")
    .slice(0, 40);
}

export function TeachOps({
  teamId,
  targets,
  preferred,
  onSaved,
  compact = false,
}: {
  teamId: string;
  /** What a wish can be about, besides the whole team. */
  targets: TeachTarget[];
  /** Chosen when it changes (the thing selected on the map). */
  preferred?: string | null;
  onSaved?: () => void;
  compact?: boolean;
}) {
  const queryClient = useQueryClient();
  const [text, setText] = useState("");
  const [scope, setScope] = useState("team");
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (preferred && targets.some((target) => target.scope === preferred)) setScope(preferred);
  }, [preferred, targets]);

  const remember = useMutation({
    mutationFn: () => api.ops.addWish(teamId, { text: text.trim(), scope }),
    onSuccess: (data) => {
      queryClient.setQueryData(["ops-memory", teamId], data);
      void queryClient.invalidateQueries({ queryKey: ["ops-brain", teamId] });
      setText("");
      setError(null);
      setSaved(true);
      onSaved?.();
    },
    onError: (caught) => setError(vaultErrorMessage(caught)),
  });

  return (
    <form
      className={`grid gap-2 rounded-lg border border-border-default bg-surface ${compact ? "p-3" : "p-4"}`}
      onSubmit={(event) => {
        event.preventDefault();
        if (text.trim()) remember.mutate();
      }}
    >
      <div>
        <h3 className="flex items-center gap-1.5 text-sm font-medium text-fg">
          <BookmarkPlus size={14} aria-hidden /> {t("Teach Ops")}
        </h3>
        <p className="mt-0.5 text-xs text-fg-secondary">
          {t(
            "Something Ops should always keep in mind: a rule, a habit, how your team likes things done. It reads these before every job, and your word beats its own conclusions.",
          )}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label={t("What Ops should remember")}
          placeholder={t("For example: never deploy on Friday afternoon")}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setSaved(false);
          }}
          className="min-w-48 flex-1"
        />
        <NativeSelect
          aria-label={t("What it applies to")}
          value={scope}
          onChange={(event) => setScope(event.target.value)}
          className="w-auto max-w-56"
        >
          <option value="team">{t("The whole team")}</option>
          {targets.map((target) => (
            <option key={target.scope} value={target.scope}>
              {target.label}
            </option>
          ))}
        </NativeSelect>
        <Button type="submit" variant="primary" disabled={!text.trim() || remember.isPending}>
          {t("Remember")}
        </Button>
      </div>
      {error && <p className="text-xs text-danger">{error}</p>}
      {saved && !error && (
        <p className="text-xs text-fg-muted" role="status">
          {t("Remembered. Ops will keep it in mind from its next job.")}
        </p>
      )}
    </form>
  );
}
