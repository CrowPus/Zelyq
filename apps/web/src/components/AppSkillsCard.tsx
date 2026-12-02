import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BookMarked, Trash2 } from "lucide-react";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import { Button, Card, confirmAction, toast } from "./ui";

/** Who a skill is for, in the words the person sees. */
function audienceWord(agent: string): string {
  switch (agent) {
    case "main":
      return t("the agent");
    case "builder":
      return t("builders");
    case "designer":
      return t("Designer");
    case "cinematic":
      return t("Cinematic engineer");
    case "devops":
      return t("DevOps");
    case "security":
      return t("Security & QA");
    default:
      return agent;
  }
}

/**
 * Guidance the agent saved for this app (App skills, on by default and switched off from the
 * chat's + menu). Kept in Zelyq's records, not the app's files; removing one is for good.
 */
export function AppSkillsCard({ projectId, canEdit }: { projectId: string; canEdit: boolean }) {
  const queryClient = useQueryClient();
  const skills = useQuery({
    queryKey: ["app-skills", projectId],
    queryFn: () => api.listAppSkills(projectId),
  });
  const remove = useMutation({
    mutationFn: (name: string) => api.removeAppSkill(projectId, name),
    onSuccess: async (_result, name) => {
      await queryClient.invalidateQueries({ queryKey: ["app-skills", projectId] });
      toast.success(t("Removed the skill {name}", { name }));
    },
    onError: (error) => toast.error((error as Error).message),
  });

  async function confirmRemove(name: string) {
    const ok = await confirmAction({
      title: t("Remove the skill {name}?", { name }),
      description: t(
        "The agent no longer reads it for this app. It can write a new one if it learns something again.",
      ),
      confirmLabel: t("Remove skill"),
      danger: true,
    });
    if (ok) remove.mutate(name);
  }

  const list = skills.data?.skills ?? [];
  return (
    <Card
      title={t("Skills the agent learned")}
      description={t(
        "While App skills are on (the default; + menu in the chat), the agent keeps what it learns about this app — your choices, what worked, a better way than its defaults — and reads it in later chats. Kept with this app in Zelyq, never pushed or deployed.",
      )}
    >
      {list.length === 0 ? (
        <p className="text-sm text-fg-secondary">
          {skills.isLoading ? t("Loading…") : t("None yet.")}
        </p>
      ) : (
        <ul className="flex flex-col divide-y divide-border-default">
          {list.map((skill) => (
            <li key={skill.name} className="flex items-start gap-3 py-3 first:pt-0 last:pb-0">
              <BookMarked size={16} className="mt-0.5 shrink-0 text-fg-muted" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="font-mono text-sm text-fg">{skill.name}</p>
                <p className="mt-0.5 text-sm text-fg-secondary">{skill.description}</p>
                <p className="mt-0.5 text-xs text-fg-muted">
                  {t("For: {who}", { who: skill.agents.map(audienceWord).join(", ") })}
                </p>
                <details className="mt-1">
                  <summary className="cursor-pointer text-xs text-fg-secondary hover:text-fg">
                    {t("Read it")}
                  </summary>
                  <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-surface-subtle p-3 text-xs text-fg-secondary">
                    {skill.body}
                  </pre>
                </details>
              </div>
              {canEdit && (
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Trash2 size={14} />}
                  disabled={remove.isPending}
                  onClick={() => confirmRemove(skill.name)}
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
