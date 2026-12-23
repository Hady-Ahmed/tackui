import { HttpAgent } from "@ag-ui/client";
import jwt from "jsonwebtoken";
import {
  buildComponentConfig,
  buildRequirements,
  fetchAgentosModels,
  fetchBuilderTools,
  resolveBuilderModel,
  BuilderValidationError,
} from "@/lib/agents/builder";
import { resolveBuilderRequirements, emptyBuilderRunResolution } from "@/lib/agents/run-gate";
import { getRunContextItems, type RequestUser } from "@/lib/auth/request-context";
import { AGENTOS_BASE_URL, AGENTOS_JWT_SECRET } from "@/lib/config/agentos";
import { getConnectorsByIds } from "@/lib/connectors/connector-store";
import type { Mission } from "./types";
import type { MissionModel, MissionTool } from "./setup";

export function selectedConnectorIds(tools: MissionTool[]): string[] {
  return [...new Set(tools.filter((tool) => tool.kind === "connector").map((tool) => tool.source))];
}

export async function resolveMissionSetup(orgId: string, model: MissionModel, tools: MissionTool[]) {
  const ids = selectedConnectorIds(tools);
  const [models, catalog, connectors] = await Promise.all([
    fetchAgentosModels(),
    tools.some((tool) => tool.kind === "toolkit") ? fetchBuilderTools() : [],
    ids.length ? getConnectorsByIds(orgId, ids) : new Map(),
  ]);
  const chosenModel = resolveBuilderModel(model, models);
  const chosenTools = catalog.filter((entry) => tools.some((tool) =>
    tool.kind === "toolkit" && tool.source === entry.toolkit && tool.name === entry.name));
  const chosenConnectors = ids.flatMap((id) => {
    const connector = connectors.get(id);
    return connector ? [{ id, name: connector.name }] : [];
  });
  const requirements = buildRequirements({
    tools: chosenTools,
    connectors: chosenConnectors,
  }, chosenModel, chosenTools);
  return { chosenModel, chosenTools, chosenConnectors, requirements };
}

export async function checkMissionRun(user: RequestUser, mission: Mission) {
  try {
    const setup = await resolveMissionSetup(mission.orgId, mission.model, mission.tools);
    const resolution = await resolveBuilderRequirements(user, setup.requirements);
    const component = buildComponentConfig(`mission-${mission.id}`, {
      name: "Mission",
      instructions: "Work only on the current Mission and report the outcome with mission_report.",
      tools: setup.chosenTools,
      connectorIds: setup.chosenConnectors.map(({ id }) => id),
    }, setup.chosenModel, setup.chosenTools);
    return { ...resolution, component };
  } catch (error) {
    if (!(error instanceof BuilderValidationError)) throw error;
    return {
      ...emptyBuilderRunResolution(),
      blockers: [{ kind: "config" as const, code: "MISSION_MODEL_UNAVAILABLE", message: error.message }],
      component: null,
    };
  }
}

export function createMissionRunnerAgent(user: RequestUser, mission: Mission) {
  if (!AGENTOS_BASE_URL || !AGENTOS_JWT_SECRET) return null;
  const token = jwt.sign({
    sub: user.id,
    mission_id: mission.id,
    thread_id: mission.threadId,
    scopes: ["app:mission"],
  }, AGENTOS_JWT_SECRET, { algorithm: "HS256", expiresIn: (mission.cycleTimeoutMinutes + 15) * 60 });
  const agent = new HttpAgent({
    agentId: `mission-${mission.id}`,
    url: `${AGENTOS_BASE_URL}/mission-runs/${encodeURIComponent(mission.id)}`,
    headers: { Authorization: `Bearer ${token}` },
  });
  agent.use((input, next) => next.run({
    ...input,
    context: getRunContextItems().map(({ description, value }) => ({ description, value })),
  }));
  return agent;
}

export async function validateMissionSetup(
  orgId: string,
  model: MissionModel,
  tools: MissionTool[],
  savedTools: MissionTool[] = [],
) {
  const added = tools.filter((tool) => !savedTools.some((saved) =>
    saved.kind === tool.kind && saved.source === tool.source && saved.name === tool.name));
  const setup = await resolveMissionSetup(orgId, model, added);
  for (const tool of added) {
    const available = tool.kind === "toolkit"
      ? setup.chosenTools.some((entry) => entry.toolkit === tool.source && entry.name === tool.name)
      : setup.chosenConnectors.some(({ id }) => id === tool.source);
    if (!available) throw new BuilderValidationError(`Tool "${tool.name}" is unavailable in this workspace.`);
  }
}
