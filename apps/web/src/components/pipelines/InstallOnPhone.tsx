import { useMutation } from "@tanstack/react-query";
import { Copy, Smartphone } from "lucide-react";
import QRCode from "qrcode";
import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { formatDateTime } from "../../lib/format";
import { t } from "../../lib/i18n";
import { Button, Dialog, Spinner, toast } from "../ui";

/**
 * An app built by a run, installed on a phone by scanning a code: the server makes a link the
 * phone opens without signing in (for a week), and the code carries it.
 */
export function InstallOnPhone({
  teamId,
  artifact,
}: {
  teamId: string;
  artifact: { id: string; name: string; installable: string[] };
}) {
  const [open, setOpen] = useState(false);
  const [qr, setQr] = useState<string | null>(null);
  const link = useMutation({
    mutationFn: () => api.pipelines.installLink(teamId, artifact.id),
  });
  const url = link.data ? `${window.location.origin}${link.data.path}` : null;

  useEffect(() => {
    if (!url) return;
    void QRCode.toDataURL(url, { margin: 1, width: 240, errorCorrectionLevel: "M" })
      .then(setQr)
      .catch(() => setQr(null));
  }, [url]);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next && !link.data && !link.isPending) link.mutate();
      }}
      title={t("Install on a phone")}
      description={t(
        "Scan the code with the phone's camera and open the link. Anyone with the link can install the app, for 7 days.",
      )}
      size="sm"
      trigger={
        <button
          type="button"
          className="flex items-center gap-1 rounded border border-border-default px-2 py-1 hover:bg-surface-hover"
        >
          <Smartphone size={12} /> {t("Install on a phone")}
        </button>
      }
    >
      <div className="flex flex-col items-center gap-3 text-sm">
        {link.isError ? (
          <p className="text-danger">{(link.error as Error).message}</p>
        ) : !qr || !url || !link.data ? (
          <Spinner />
        ) : (
          <>
            <img
              src={qr}
              alt={t("QR code to install the app")}
              width={240}
              height={240}
              className="rounded-lg bg-white p-2"
            />
            <p className="text-center text-xs text-fg-muted">
              {link.data.files.join(", ")} ·{" "}
              {t("works until {date}", { date: formatDateTime(link.data.expiresAt) })}
            </p>
            <Button
              variant="secondary"
              size="sm"
              onClick={() =>
                void navigator.clipboard
                  .writeText(url)
                  .then(() => toast.success(t("Link copied")))
                  .catch(() => toast.error(t("Could not copy")))
              }
            >
              <Copy size={13} /> {t("Copy link")}
            </Button>
          </>
        )}
      </div>
    </Dialog>
  );
}
