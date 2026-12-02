import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Trash2, Wrench } from "lucide-react";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import { Button, Card, confirmAction, toast } from "./ui";

/**
 * The tools the agent made for this app (App tools, switched on from the chat's + menu). They
 * stay with the app and are never pushed or deployed; removing one deletes it for good.
 */
export function AppToolsCard({ projectId, canEdit }: { projectId: string; canEdit: boolean }) {
  const queryClient = useQueryClient();
  const tools = useQuery({
    queryKey: ["app-tools", projectId],
    queryFn: () => api.listAppTools(projectId),
  });
  const remove = useMutation({
    mutationFn: (name: string) => api.removeAppTool(projectId, name),
    onSuccess: async (_result, name) => {
      await queryClient.invalidateQueries({ queryKey: ["app-tools", projectId] });
      toast.success(t("Removed the tool {name}", { name }));
    },
    onError: (error) => toast.error((error as Error).message),
  });

  async function confirmRemove(name: string) {
    const ok = await confirmAction({
      title: t("Remove the tool {name}?", { name }),
      description: t(
        "The agent can no longer use it in this app. It can make a new one if a task needs it again.",
      ),
      confirmLabel: t("Remove tool"),
      danger: true,
    });
    if (ok) remove.mutate(name);
  }

  const list = tools.data?.tools ?? [];
  return (
    <Card
      title={t("Tools the agent made")}
      description={t(
        "With App tools on in the chat (+ menu), the agent can build a tool of its own when a task needs one. Tools stay with this app, run in its sandbox, and are never pushed or deployed.",
      )}
    >
      {list.length === 0 ? (
        <p className="text-sm text-fg-secondary">
          {tools.isLoading ? t("Loading…") : t("None yet.")}
        </p>
      ) : (
        <ul className="flex flex-col divide-y divide-border-default">
          {list.map((tool) => (
            <li key={tool.name} className="flex items-start gap-3 py-3 first:pt-0 last:pb-0">
              <Wrench size={16} className="mt-0.5 shrink-0 text-fg-muted" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="font-mono text-sm text-fg">{tool.name}</p>
                <p className="mt-0.5 text-sm text-fg-secondary">
                  {tool.present ? tool.description : t("Its files are gone. It no longer loads.")}
                </p>
              </div>
              {canEdit && (
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Trash2 size={14} />}
                  disabled={remove.isPending}
                  onClick={() => confirmRemove(tool.name)}
                >
                  {t("Remove")}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
