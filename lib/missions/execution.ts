import { HttpAgent } from "@ag-ui/client";
import jwt from "jsonwebtoken";
import {
  AgentosError,
  appTool,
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
import { listApps, listAppActions } from "@/lib/integrations/composio/client";
import type { Mission } from "./types";
import { isMissionAppTool, type MissionModel, type MissionTool } from "./setup";

export function selectedConnectorIds(tools: MissionTool[]): string[] {
  return [...new Set(tools.filter((tool) => tool.kind === "connector").map((tool) => tool.source))];
}

export async function resolveMissionSetup(orgId: string, model: MissionModel, tools: MissionTool[]) {
  const ids = selectedConnectorIds(tools);
  const appSlugs = new Set(tools.filter(isMissionAppTool).map((tool) => tool.source));
  const [models, catalog, connectors, apps] = await Promise.all([
    fetchAgentosModels(),
    tools.some((tool) => tool.kind === "toolkit") ? fetchBuilderTools() : [],
    ids.length ? getConnectorsByIds(orgId, ids) : new Map(),
    appSlugs.size ? listApps().catch(() => []) : [],
  ]);
  const chosenModel = resolveBuilderModel(model, models);
  const chosenTools = [
    ...catalog.filter((entry) => tools.some((tool) =>
      tool.kind === "toolkit" && tool.source === entry.toolkit && tool.name === entry.name)),
    ...[...appSlugs].map((slug) => appTool({ slug, name: apps.find((app) => app.slug === slug)?.name ?? slug })),
  ];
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
    saved.kind === tool.kind && saved.source === tool.source && saved.name === tool.name &&
    (!isMissionAppTool(tool) || (isMissionAppTool(saved) && saved.version === tool.version))));
  const setup = await resolveMissionSetup(orgId, model, added);
  for (const tool of added) {
    if (isMissionAppTool(tool)) continue;
    const available = tool.kind === "toolkit"
      ? setup.chosenTools.some((entry) => entry.toolkit === tool.source && entry.name === tool.name)
      : setup.chosenConnectors.some(({ id }) => id === tool.source);
    if (!available) throw new BuilderValidationError(`Tool "${tool.name}" is unavailable in this workspace.`);
  }

  const addedAppTools = added.filter(isMissionAppTool);
  if (!addedAppTools.length) return;
  const apps = await listApps().catch(() => {
    throw new AgentosError(502, "Couldn’t load apps. Try again shortly.");
  });
  const selectedApps = [...new Set(addedAppTools.map(({ source }) => source))];
  for (const slug of selectedApps) {
    if (!apps.some((app) => app.slug === slug)) {
      throw new BuilderValidationError(`App "${slug}" is unavailable in this workspace.`);
    }
  }
  for (let offset = 0; offset < selectedApps.length; offset += 8) {
    const batch = selectedApps.slice(offset, offset + 8);
    await Promise.all(batch.map(async (slug) => {
      const selected = addedAppTools.filter((tool) => tool.source === slug);
      const bundle = selected.find((tool) => tool.kind === "app_bundle");
      const actions = await listAppActions(slug, bundle?.version).catch(() => {
        throw new AgentosError(502, "Couldn’t load app actions. Try again shortly.");
      });
      if (bundle && !actions.length) {
        throw new BuilderValidationError(`This version of "${slug}" has no available actions. Add the app again to use the current version.`);
      }
      for (const tool of selected) {
        if (tool.kind === "app" && !actions.some((action) => action.slug === tool.name && action.version === tool.version)) {
          throw new BuilderValidationError(`Action "${tool.name}" is unavailable. Refresh Apps and select an available action.`);
        }
      }
    }));
  }
}
