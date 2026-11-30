import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import { teamKey, teamPaths } from "../lib/routes";
import { addressFrom, TeamAddressField } from "./TeamAddressField";
import { Button, Dialog, Field, Input, toast } from "./ui";

/** Create a team, then go straight to it. */
export function NewTeamDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
}) {
  const [name, setName] = useState("");
  // Follows the name until the person types their own.
  const [address, setAddress] = useState("");
  const [ownAddress, setOwnAddress] = useState(false);
  const [addressOk, setAddressOk] = useState(false);
  const fromName = addressFrom(name).replace(/-$/, "");
  // Following the name: the free address the server would give it (rovax-2 when rovax is taken).
  const free = useQuery({
    queryKey: ["team-address-free", fromName],
    queryFn: () => api.teamAddress({ slug: fromName, name }),
    enabled: !ownAddress && fromName.length > 0,
    staleTime: 10_000,
  });
  const shownAddress = ownAddress
    ? address
    : free.data && free.data.slug === fromName && !free.data.available
      ? (free.data.suggestion ?? fromName)
      : fromName;
  const close = (next: boolean) => {
    if (!next) {
      setName("");
      setAddress("");
      setOwnAddress(false);
      setError(null);
    }
    onOpenChange(next);
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  async function create() {
    if (!name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const { team } = await api.createTeam(name.trim(), ownAddress ? shownAddress : undefined);
      await queryClient.invalidateQueries({ queryKey: ["session"] });
      await queryClient.invalidateQueries({ queryKey: ["teams"] });
      onOpenChange(false);
      setName("");
      setAddress("");
      setOwnAddress(false);
      toast.success(t("Created {name}", { name: team.name }));
      navigate(teamPaths(teamKey(team)).home);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={close}
      title={t("New team")}
      description={t(
        "A team has its own apps, Vault, pipelines and settings. You can invite people once it exists.",
      )}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={() => close(false)}>
            {t("Cancel")}
          </Button>
          <Button
            variant="primary"
            loading={busy}
            disabled={!name.trim() || (ownAddress && !addressOk)}
            onClick={create}
          >
            {t("Create team")}
          </Button>
        </>
      }
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        <Field label={t("Team name")} error={error}>
          <Input
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={t("Design team")}
            maxLength={80}
          />
        </Field>
        <div className="mt-3">
          <TeamAddressField
            value={shownAddress}
            name={name}
            onChange={(next) => {
              setOwnAddress(true);
              setAddress(next);
            }}
            onValidity={setAddressOk}
          />
        </div>
      </form>
    </Dialog>
  );
}
