import {
  installGithubSkillsSchema,
  previewGithubSkillsSchema,
  skillCheckerSchema,
  uploadSkillSchema,
  ZelyqError,
} from "@zelyq/core";
import type { FastifyInstance } from "fastify";
import type { AccessControl } from "../services/access.js";
import type { TeamSkillService } from "../services/team-skills.js";

type Team = { Params: { teamId: string } };
type TeamSkill = { Params: { teamId: string; name: string } };

/**
 * A team's skills: everyone in the team sees which its agent has; its admins install them from
 * GitHub or a folder, update and remove them. They reach only this team's chats.
 */
export function registerTeamSkillRoutes(
  app: FastifyInstance,
  deps: { teamSkills: TeamSkillService; access: AccessControl },
): void {
  const { access, teamSkills } = deps;

  const admin = async (request: Parameters<AccessControl["requireUser"]>[0], teamId: string) => {
    const user = access.requireUser(request);
    await access.requireTeamRole(user, teamId, "admin");
    return user;
  };

  app.get<Team>("/api/teams/:teamId/skills", async (request) => {
    const user = access.requireUser(request);
    await access.requireTeamRole(user, request.params.teamId, "viewer");
    return { skills: await teamSkills.list(request.params.teamId) };
  });

  app.get<Team>("/api/teams/:teamId/skills/checker", async (request) => {
    const user = access.requireUser(request);
    await access.requireTeamRole(user, request.params.teamId, "viewer");
    return teamSkills.checkerState(request.params.teamId);
  });

  app.put<Team>("/api/teams/:teamId/skills/checker", async (request) => {
    await admin(request, request.params.teamId);
    return teamSkills.setChecker(request.params.teamId, skillCheckerSchema.parse(request.body));
  });

  app.post<Team>("/api/teams/:teamId/skills/github/preview", async (request) => {
    await admin(request, request.params.teamId);
    const input = previewGithubSkillsSchema.parse(request.body);
    return { preview: await teamSkills.preview(request.params.teamId, input.source) };
  });

  app.post<Team>("/api/teams/:teamId/skills/github/install", async (request, reply) => {
    const user = await admin(request, request.params.teamId);
    const input = installGithubSkillsSchema.parse(request.body);
    const result = await teamSkills.installFromGithub(request.params.teamId, user.id, input);
    reply.status(result.skills.length ? 201 : 200);
    return result;
  });

  app.post<Team>("/api/teams/:teamId/skills/upload", async (request, reply) => {
    const user = await admin(request, request.params.teamId);
    const input = uploadSkillSchema.parse(request.body);
    const skill = await teamSkills.upload(
      request.params.teamId,
      user.id,
      input.files.map((file) => ({ path: file.path, bytes: Buffer.from(file.data, "base64") })),
    );
    reply.status(201);
    return { skill };
  });

  app.post<TeamSkill>("/api/teams/:teamId/skills/:name/update", async (request) => {
    const user = await admin(request, request.params.teamId);
    return teamSkills.update(request.params.teamId, user.id, request.params.name);
  });

  app.post<TeamSkill>("/api/teams/:teamId/skills/:name/check", async (request) => {
    await admin(request, request.params.teamId);
    return { skill: await teamSkills.recheck(request.params.teamId, request.params.name) };
  });

  app.delete<TeamSkill>("/api/teams/:teamId/skills/:name", async (request, reply) => {
    await admin(request, request.params.teamId);
    if (!request.params.name) throw ZelyqError.badRequest("Which skill?");
    await teamSkills.remove(request.params.teamId, request.params.name);
    reply.status(204);
  });
}
