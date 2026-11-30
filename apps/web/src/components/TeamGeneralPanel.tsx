import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useSession } from "../hooks/useSession";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import { teamKey, teamPaths } from "../lib/routes";
import { TeamAddressField } from "./TeamAddressField";
import { Button, Field, Input, toast } from "./ui";

/**
 * Team settings → Name and address: what the team is called and where it lives
 * (zelyq.example/<address>). An admin changes them; the old address keeps opening the team,
 * so links people saved still work.
 */
export function TeamGeneralPanel({ teamId, canManage }: { teamId: string; canManage: boolean }) {
  const { teams } = useSession();
  const team = teams.find((one) => one.id === teamId);
  const [name, setName] = useState(team?.name ?? "");
  const [address, setAddress] = useState(team?.slug ?? "");
  const [addressOk, setAddressOk] = useState(true);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  // Changed elsewhere (another admin) while nothing is typed here: show what it is now.
  const [seen, setSeen] = useState({ name: team?.name, slug: team?.slug });
  if (team && (team.name !== seen.name || team.slug !== seen.slug)) {
    const untouched = name === seen.name && address === seen.slug;
    setSeen({ name: team.name, slug: team.slug });
    if (untouched) {
      setName(team.name);
      setAddress(team.slug);
    }
  }

  const save = useMutation({
    mutationFn: () =>
      api.updateTeam(teamId, {
        ...(name.trim() !== team?.name ? { name: name.trim() } : {}),
        ...(address !== team?.slug ? { slug: address } : {}),
      }),
    onSuccess: async ({ team: saved }) => {
      await queryClient.invalidateQueries({ queryKey: ["session"] });
      await queryClient.invalidateQueries({ queryKey: ["teams"] });
      toast.success(t("Saved."));
      // This page's own address changed with it.
      if (saved && saved.slug !== team?.slug) {
        navigate(`${teamPaths(teamKey(saved)).settings("general")}`, { replace: true });
      }
    },
    onError: (caught) => toast.error((caught as Error).message),
  });

  if (!team) return null;
  const changed = name.trim() !== team.name || address !== team.slug;
  return (
    <section className="grid max-w-xl gap-4" aria-label={t("Name and address")}>
      <div>
        <h2 className="text-sm font-medium text-fg">{t("Name and address")}</h2>
        <p className="mt-0.5 text-xs text-fg-secondary">
          {t(
            "What the team is called, and the address its pages live at. When the address changes, the old one keeps working: links people saved take them to the new one.",
          )}
        </p>
      </div>
      <Field label={t("Team name")}>
        <Input
          value={name}
          disabled={!canManage}
          onChange={(event) => setName(event.target.value)}
          maxLength={80}
        />
      </Field>
      <TeamAddressField
        value={address}
        name={name}
        teamId={teamId}
        current={team.slug}
        disabled={!canManage}
        onChange={setAddress}
        onValidity={setAddressOk}
      />
      {canManage && (
        <div className="flex gap-2">
          <Button
            variant="primary"
            loading={save.isPending}
            disabled={!changed || !name.trim() || !address || !addressOk}
            onClick={() => save.mutate()}
          >
            {t("Save")}
          </Button>
          {changed && (
            <Button
              variant="ghost"
              onClick={() => {
                setName(team.name);
                setAddress(team.slug);
              }}
            >
              {t("Cancel")}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
