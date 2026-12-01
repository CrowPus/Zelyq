import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type Project, roleAtLeast } from "@zelyq/core";
import {
  LayoutDashboard,
  LayoutGrid,
  List,
  MoreHorizontal,
  Plus,
  Settings,
  Sparkles,
  Trash2,
} from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { AppCardThumb } from "../components/AppCardThumb";
import { AppShell } from "../components/AppShell";
import {
  FilterSelect,
  ListToolbar,
  matches,
  NothingMatches,
  Pager,
  pageOf,
  SearchBox,
  useListParams,
} from "../components/ListControls";
import { StartComposer } from "../components/StartComposer";
import {
  Button,
  Card,
  type Column,
  confirmAction,
  DataTable,
  EmptyState,
  IconButton,
  Menu,
  MenuItem,
  MenuSeparator,
  PageBody,
  RelativeTime,
  SegmentedControl,
  Skeleton,
  StatusBadge,
  statusOf,
  toast,
} from "../components/ui";
import { useActiveTeam } from "../hooks/useActiveTeam";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import { useTeamPaths } from "../lib/routes";

/** Cards sit three to a row on a wide screen and two on a narrower one: 12
 *  fills whole rows in both. */
const APPS_PER_PAGE = 12;
const VIEW_KEY = "zelyq.apps.view";

const NewAppDialog = lazy(async () => ({
  default: (await import("../components/NewAppDialog")).NewAppDialog,
}));

export function ProjectListPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const p = useTeamPaths();
  const [params, setParams] = useSearchParams();
  // ?new=1 opens the dialog on a stack, ?new=git on importing a repository.
  const creating = params.get("new") === "1" || params.get("new") === "git";
  const importing = params.get("new") === "git";
  // Mounted from the first time it is opened, and kept, so closing still animates.
  const [dialogWanted, setDialogWanted] = useState(creating);
  useEffect(() => {
    if (creating) setDialogWanted(true);
  }, [creating]);
  const setCreating = (open: boolean | "git") =>
    setParams(
      (current) => {
        const copy = new URLSearchParams(current);
        if (open) copy.set("new", open === "git" ? "git" : "1");
        else copy.delete("new");
        return copy;
      },
      { replace: true },
    );
  const [view, setViewState] = useState<"grid" | "list">(() => {
    try {
      return localStorage.getItem(VIEW_KEY) === "list" ? "list" : "grid";
    } catch {
      return "grid";
    }
  });
  const setView = (next: "grid" | "list") => {
    setViewState(next);
    try {
      localStorage.setItem(VIEW_KEY, next);
    } catch {
      // A remembered view is a convenience.
    }
  };

  const projects = useQuery({ queryKey: ["projects"], queryFn: api.listProjects });
  const { team } = useActiveTeam();
  const templates = useQuery({ queryKey: ["templates"], queryFn: api.listTemplates });
  const teams = useQuery({ queryKey: ["teams"], queryFn: api.listTeams });

  const templateByName = new Map((templates.data?.templates ?? []).map((t) => [t.name, t]));

  const filters = useListParams(`apps.${team?.id ?? "all"}`, ["q", "status", "stack", "sort"]);
  const q = filters.get("q");
  const statusFilter = filters.get("status");
  const stack = filters.get("stack");
  const sort = filters.get("sort");
  const all = (projects.data?.projects ?? []).filter(
    (project) => !team || project.teamId === team.id,
  );
  const statuses = [...new Set(all.map((project) => project.status))].sort();
  const stacks = [...new Set(all.map((project) => project.template))].sort();
  const shown = all
    .filter(
      (project) =>
        matches(q, project.name, project.description, project.template) &&
        (!statusFilter || project.status === statusFilter) &&
        (!stack || project.template === stack),
    )
    .sort((a, b) =>
      sort === "name"
        ? a.name.localeCompare(b.name)
        : sort === "oldest"
          ? a.updatedAt.localeCompare(b.updatedAt)
          : b.updatedAt.localeCompare(a.updatedAt),
    );
  const { rows: list, page } = pageOf(shown, filters.page, APPS_PER_PAGE);
  const roleByTeam = new Map((teams.data?.teams ?? []).map((t) => [t.id, t.role]));
  const canDelete = (teamId: string): boolean => {
    const role = roleByTeam.get(teamId);
    return role !== undefined && roleAtLeast(role, "admin");
  };

  async function remove(project: Project) {
    const ok = await confirmAction({
      title: t("Delete {name}?", { name: project.name }),
      description: t(
        "Its files, conversation, snapshots and preview are deleted for everyone in the team. This cannot be undone.",
      ),
      confirmLabel: t("Delete app"),
      danger: true,
      typeToConfirm: project.name,
    });
    if (!ok) return;
    try {
      await api.deleteProject(project.id);
      await queryClient.invalidateQueries({ queryKey: ["projects"] });
      toast.success(t("{name} was deleted", { name: project.name }));
    } catch (error) {
      toast.error((error as Error).message);
    }
  }

  const appMenu = (project: Project) => (
    <Menu
      trigger={
        <IconButton size="sm" label={t("Actions for {name}", { name: project.name })}>
          <MoreHorizontal size={15} />
        </IconButton>
      }
    >
      <MenuItem icon={<Sparkles size={14} />} onSelect={() => navigate(p.app(project.id))}>
        {t("Open builder")}
      </MenuItem>
      <MenuItem
        icon={<LayoutDashboard size={14} />}
        onSelect={() => navigate(p.app(project.id, "overview"))}
      >
        {t("Overview")}
      </MenuItem>
      <MenuItem
        icon={<Settings size={14} />}
        onSelect={() => navigate(p.app(project.id, "settings"))}
      >
        {t("Settings")}
      </MenuItem>
      {canDelete(project.teamId) && (
        <>
          <MenuSeparator />
          <MenuItem icon={<Trash2 size={14} />} danger onSelect={() => void remove(project)}>
            {t("Delete app")}
          </MenuItem>
        </>
      )}
    </Menu>
  );

  const columns: Column<Project>[] = [
    {
      id: "name",
      header: "Name",
      sortValue: (project) => project.name.toLowerCase(),
      cell: (project) => (
        <Link
          to={p.app(project.id)}
          className="flex items-center gap-2.5 font-medium text-fg hover:underline"
        >
          <span className="size-8 shrink-0 overflow-hidden rounded-md border border-border-default">
            <AppCardThumb project={project} height="size-8" />
          </span>
          {project.name}
        </Link>
      ),
    },
    {
      id: "stack",
      header: t("Stack"),
      hideBelow: "md",
      sortValue: (project) => templateByName.get(project.template)?.title ?? project.template,
      cell: (project) => (
        <span className="flex items-center gap-1.5 text-fg-secondary">
          {templateByName.get(project.template)?.icon && (
            <img src={`/${templateByName.get(project.template)!.icon}`} alt="" className="size-4" />
          )}
          {templateByName.get(project.template)?.title ?? project.template}
        </span>
      ),
    },
    {
      id: "status",
      header: t("Status"),
      hideBelow: "sm",
      sortValue: (project) => project.status,
      cell: (project) => (
        <StatusBadge
          status={statusOf(project.status)}
          label={project.status === "ready" ? t("Ready") : undefined}
          variant="inline"
        />
      ),
    },
    {
      id: "updated",
      header: "Updated",
      sortValue: (project) => project.updatedAt,
      cell: (project) => <RelativeTime value={project.updatedAt} className="text-fg-secondary" />,
    },
    {
      id: "actions",
      header: <span className="sr-only">{t("Actions")}</span>,
      align: "end",
      width: "w-12",
      cell: appMenu,
    },
  ];

  return (
    <AppShell crumbs={[{ label: t("Apps") }]}>
      <PageBody>
        <StartComposer
          teamId={team?.id}
          templates={templates.data?.templates ?? []}
          onImport={() => setCreating("git")}
          onBlank={() => setCreating(true)}
        />

        {all.length > 0 && (
          <div className="mb-4 flex items-center gap-2">
            <h2 className="text-base font-semibold text-fg">{t("Your apps")}</h2>
            <span className="text-xs text-fg-muted">{all.length}</span>
            <Button
              variant="secondary"
              size="sm"
              icon={<Plus size={14} strokeWidth={2} />}
              onClick={() => setCreating(true)}
              className="ml-auto"
            >
              {t("New app")}
            </Button>
          </div>
        )}

        {all.length > 0 && (
          <div className="mb-5 flex flex-wrap items-center gap-2">
            <div className="min-w-0 flex-1">
              <ListToolbar>
                <SearchBox
                  value={q}
                  onChange={(value) => filters.set({ q: value })}
                  placeholder={t("Search apps")}
                />
                {statuses.length > 1 && (
                  <FilterSelect
                    label={t("Status")}
                    value={statusFilter}
                    onChange={(value) => filters.set({ status: value })}
                    options={[
                      { value: "", label: t("Any status") },
                      ...statuses.map((value) => ({
                        value,
                        label: `${value[0]?.toUpperCase()}${value.slice(1)} (${all.filter((project) => project.status === value).length})`,
                      })),
                    ]}
                  />
                )}
                {stacks.length > 1 && (
                  <FilterSelect
                    label={t("Stack")}
                    value={stack}
                    onChange={(value) => filters.set({ stack: value })}
                    options={[
                      { value: "", label: t("Any stack") },
                      ...stacks.map((value) => ({
                        value,
                        label: `${templateByName.get(value)?.title ?? value} (${all.filter((project) => project.template === value).length})`,
                      })),
                    ]}
                  />
                )}
                <FilterSelect
                  label={t("Order")}
                  value={sort}
                  onChange={(value) => filters.set({ sort: value })}
                  options={[
                    { value: "", label: t("Recently updated") },
                    { value: "name", label: t("Name A–Z") },
                    { value: "oldest", label: t("Least recently updated") },
                  ]}
                />
              </ListToolbar>
            </div>
            <SegmentedControl
              label={t("View")}
              value={view}
              onValueChange={setView}
              options={[
                {
                  value: "grid",
                  label: <span className="sr-only">{t("Grid")}</span>,
                  icon: <LayoutGrid size={14} />,
                },
                {
                  value: "list",
                  label: <span className="sr-only">{t("List")}</span>,
                  icon: <List size={14} />,
                },
              ]}
            />
          </div>
        )}

        {projects.isLoading && (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="aspect-[16/12]" />
            ))}
          </div>
        )}

        {!projects.isLoading && all.length === 0 && (
          <Card padded={false}>
            <EmptyState
              icon={<LayoutGrid size={20} />}
              title={team ? t("No apps in {name} yet", { name: team.name }) : t("No apps yet")}
              description={t(
                "Create one and describe what you want built. The agent works in a real workspace, so everything it writes is a file you can read.",
              )}
              action={
                <Button
                  variant="primary"
                  icon={<Plus size={15} strokeWidth={2} />}
                  onClick={() => setCreating(true)}
                >
                  {t("New app")}
                </Button>
              }
            />
          </Card>
        )}

        {all.length > 0 && shown.length === 0 && <NothingMatches onClear={filters.clear} />}

        {list.length > 0 && view === "list" && (
          <DataTable
            caption={t("Apps")}
            rows={list}
            columns={columns}
            rowKey={(project) => project.id}
          />
        )}

        {list.length > 0 && view === "grid" && (
          <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {list.map((project) => {
              const stackOf = templateByName.get(project.template);
              return (
                <li
                  key={project.id}
                  className="group relative overflow-hidden rounded-lg border border-border-default bg-surface transition-[border-color,box-shadow] focus-within:border-border-strong hover:border-border-strong hover:shadow-[0_4px_16px_-4px_rgb(0_0_0/0.1)]"
                >
                  <Link
                    to={p.app(project.id)}
                    className="block"
                    // The name below is the link people read and tab to; the
                    // picture is the same link for the mouse.
                    tabIndex={-1}
                    aria-hidden
                  >
                    <AppCardThumb project={project} stackIcon={stackOf?.icon} />
                  </Link>
                  <div className="flex items-center gap-2 border-t border-border-default px-3.5 py-3">
                    <div className="min-w-0 flex-1">
                      <Link
                        to={p.app(project.id)}
                        className="block truncate text-sm font-medium text-fg hover:underline"
                      >
                        {project.name}
                      </Link>
                      <div className="mt-1 flex items-center gap-2 text-xs text-fg-muted">
                        {project.status !== "ready" ? (
                          <StatusBadge status={statusOf(project.status)} variant="inline" />
                        ) : (
                          <span className="truncate">{stackOf?.title ?? project.template}</span>
                        )}
                        <span aria-hidden>·</span>
                        <RelativeTime value={project.updatedAt} className="shrink-0" />
                      </div>
                    </div>
                    {appMenu(project)}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        <Pager
          page={page}
          total={shown.length}
          size={APPS_PER_PAGE}
          noun="apps"
          all={all.length}
          onPage={(n) => filters.set({ page: String(n) })}
        />
      </PageBody>

      {/* Its code (Git import, repository picker) loads the first time it is opened, not with
          the page: the page draws sooner on a slow connection. */}
      {dialogWanted && (
        <Suspense fallback={null}>
          <NewAppDialog
            open={creating}
            initialSource={importing ? "git" : "stack"}
            onOpenChange={setCreating}
            templates={templates.data?.templates ?? []}
            teamId={team?.id}
            onCreated={async (project) => {
              await queryClient.invalidateQueries({ queryKey: ["projects"] });
              navigate(p.app(project.id));
            }}
          />
        </Suspense>
      )}
    </AppShell>
  );
}
