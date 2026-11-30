import { useQuery } from "@tanstack/react-query";
import { Check, CircleAlert } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import { Input, Pressable, Spinner } from "./ui";

/** What a typed address becomes: lower case, dashes for spaces, nothing else. */
export function addressFrom(text: string): string {
  let out = "";
  for (const char of text.toLowerCase().normalize("NFKD")) {
    const keep = (char >= "a" && char <= "z") || (char >= "0" && char <= "9");
    if (keep) out += char;
    // Anything else is one dash, never two in a row, never first (a last one may be typed on).
    else if (out && !out.endsWith("-")) out += "-";
  }
  return out.slice(0, 48);
}

/**
 * A team's address, as people will type it: zelyq.example/<address>. Checked as it is typed
 * (free, one of Zelyq's own pages, another team's), with a free one suggested from the name.
 */
export function TeamAddressField({
  value,
  onChange,
  name,
  teamId,
  current,
  disabled,
  onValidity,
}: {
  value: string;
  onChange(value: string): void;
  /** The team's name, for a suggestion. */
  name: string;
  /** The team it is for, when it already exists (its own address is free for it). */
  teamId?: string;
  /** Its address now: unchanged is always fine. */
  current?: string;
  disabled?: boolean;
  onValidity?(ok: boolean): void;
}) {
  // Asked a moment after the typing stops.
  const [asked, setAsked] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setAsked(value), 300);
    return () => clearTimeout(timer);
  }, [value]);
  const unchanged = Boolean(current) && value === current;
  const check = useQuery({
    queryKey: ["team-address", asked, name, teamId],
    queryFn: () => api.teamAddress({ slug: asked, name, team: teamId }),
    enabled: Boolean(asked) && !unchanged,
    staleTime: 10_000,
  });
  const pending = !unchanged && (asked !== value || check.isFetching);
  const ok =
    unchanged || (!pending && Boolean(check.data?.available) && check.data?.slug === value);
  useEffect(() => onValidity?.(ok), [ok, onValidity]);

  const origin = typeof window === "undefined" ? "" : window.location.host;
  const hint = unchanged ? null : !value ? null : pending ? (
    <span className="inline-flex items-center gap-1 text-fg-muted">
      <Spinner /> {t("Checking…")}
    </span>
  ) : ok ? (
    <span className="inline-flex items-center gap-1 text-success">
      <Check size={12} aria-hidden /> {t("Available")}
    </span>
  ) : (
    <span className="inline-flex flex-wrap items-center gap-1 text-danger">
      <CircleAlert size={12} aria-hidden /> {check.data?.problem}
      {check.data?.suggestion && check.data.suggestion !== value && (
        <Pressable
          onClick={() => onChange(check.data?.suggestion ?? value)}
          className="text-accent underline underline-offset-2"
        >
          {t("Use {address}", { address: check.data.suggestion })}
        </Pressable>
      )}
    </span>
  );

  const id = useId();
  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className="text-sm font-medium text-fg">
        {t("Team address")}
      </label>
      <div className="flex items-stretch overflow-hidden rounded-md border border-border-default bg-surface focus-within:border-accent">
        <span className="flex items-center border-r border-border-default bg-surface-subtle px-2.5 text-xs text-fg-muted select-none">
          {origin}/
        </span>
        <Input
          id={id}
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(addressFrom(event.target.value))}
          aria-describedby={`${id}-hint`}
          placeholder={addressFrom(name) || "my-team"}
          maxLength={48}
          className="min-w-0 flex-1 rounded-none border-0 focus:ring-0"
          spellCheck={false}
          autoCapitalize="off"
        />
      </div>
      <p id={`${id}-hint`} className="text-xs text-fg-muted" aria-live="polite">
        {hint ?? t("Letters, digits and dashes.")}
      </p>
    </div>
  );
}
