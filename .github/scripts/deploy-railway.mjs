import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const SHA = /^[0-9a-f]{40}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const REQUIRED_WORKFLOWS = ["ci.yml", "ci-python.yml"];
const LIVE_STATUSES = ["SUCCESS", "SLEEPING"];
const IN_PROGRESS = new Set(["WAITING", "QUEUED", "BUILDING", "DEPLOYING", "INITIALIZING", "NEEDS_APPROVAL", "REMOVING"]);

const HISTORY = `query ServiceDeployments($input: DeploymentListInput!, $live: DeploymentListInput!, $service: String!, $environment: String!) {
  serviceInstance(serviceId: $service, environmentId: $environment) { serviceName }
  latest: deployments(input: $input, first: 1) { edges { node { id status meta } } }
  current: deployments(input: $live, first: 1) { edges { node { id status meta } } }
}`;
const DEPLOY = `mutation DeployCommit($service: String!, $environment: String!, $commit: String!) {
  serviceInstanceDeployV2(serviceId: $service, environmentId: $environment, commitSha: $commit)
}`;

function changedFiles(base, commit) {
  // Keep both paths when a rename crosses the service boundary. Both services
  // then see the deletion and addition that affect their own build contexts.
  return execFileSync("git", ["diff", "--no-renames", "--name-only", "-z", base, commit, "--"], {
    encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  }).split("\0").filter(Boolean);
}

export async function deployRailway({
  env = process.env,
  trigger,
  fetchImpl = fetch,
  diff = changedFiles,
  wait = delay,
  tell = console.log,
} = {}) {
  if (env.RAILWAY_AUTODEPLOY_ENABLED !== "true") return;
  const run = trigger ?? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")).workflow_run;
  const repository = env.GITHUB_REPOSITORY;
  const commit = run?.head_sha;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || run?.event !== "push" || run.head_branch !== "main" || run.conclusion !== "success" ||
      run.head_repository?.full_name !== repository || !SHA.test(commit)) return;

  async function request(url, options, operation) {
    const res = await fetchImpl(url, { ...options, redirect: "error", signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`${operation} returned HTTP ${res.status}`);
    return res.json();
  }

  function github(path) {
    return request(`https://api.github.com/repos/${repository}/${path}`, {
      headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: "application/vnd.github+json" },
    }, `GitHub ${path}`);
  }

  async function isCurrentMain() {
    const head = (await github("branches/main")).commit.sha;
    if (head === commit) return true;
    tell(`Skipping ${commit.slice(0, 7)} because main has advanced.`);
    return false;
  }

  if (!(await isCurrentMain())) return;
  const checked = await Promise.all(REQUIRED_WORKFLOWS.map(async (workflow) => {
    const { workflow_runs: runs } = await github(
      `actions/workflows/${workflow}/runs?branch=main&event=push&head_sha=${commit}&per_page=1`,
    );
    const latest = runs[0];
    return latest?.head_sha === commit && latest.event === "push" && latest.head_branch === "main" &&
      latest.status === "completed" && latest.conclusion === "success";
  }));
  if (!checked.every(Boolean)) {
    tell("Railway is waiting for successful CI and Python CI runs on this commit.");
    return;
  }

  const project = env.RAILWAY_PROJECT_ID;
  const environment = env.RAILWAY_ENVIRONMENT_ID;
  const targets = [
    { name: "agent-builder", id: env.RAILWAY_AGENTOS_SERVICE_ID, python: true },
    { name: "tackui", id: env.RAILWAY_WEB_SERVICE_ID, python: false },
    { name: "mission-worker", id: env.RAILWAY_WORKER_SERVICE_ID, python: false },
  ];
  if (!env.RAILWAY_PROJECT_TOKEN || ![project, environment, ...targets.map(({ id }) => id)].every(id => UUID.test(id)) ||
      new Set(targets.map(({ id }) => id)).size !== targets.length) {
    throw new Error("Configure a Railway project token and distinct production service IDs before enabling deployment.");
  }

  async function railway(query, variables, operation) {
    const { data, errors } = await request("https://backboard.railway.com/graphql/v2", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Project-Access-Token": env.RAILWAY_PROJECT_TOKEN },
      body: JSON.stringify({ query, variables }),
    }, operation);
    if (errors?.length || !data) throw new Error(`${operation} failed in Railway`);
    return data;
  }

  const { projectToken } = await railway("query TokenScope { projectToken { projectId environmentId } }", {}, "Token scope check");
  if (projectToken?.projectId !== project || projectToken.environmentId !== environment) {
    throw new Error("The Railway project token does not match the configured environment.");
  }

  async function history(target) {
    const input = { projectId: project, environmentId: environment, serviceId: target.id };
    return railway(HISTORY, { input, live: { ...input, status: { in: LIVE_STATUSES } },
      service: target.id, environment }, `Read ${target.name} deployments`);
  }

  const [agentOS, ...appServices] = await Promise.all(targets.map(async (target) => {
    const state = await history(target);
    if (state.serviceInstance?.serviceName !== target.name) {
      throw new Error("The configured Railway IDs do not match the expected production services.");
    }
    return { target, live: state.current.edges[0]?.node };
  }));

  async function deployTarget({ target, live }) {
    const base = live?.meta?.commitHash;
    if (base === commit) return;
    // Compare against what's installed so changes from a skipped merge are
    // still picked up even if the newest merge touched another service.
    if (SHA.test(base) && !diff(base, commit).some(path => path.startsWith("agent-builder/") === target.python)) return;
    const latest = (await history(target)).latest.edges[0]?.node;
    let deploymentId;
    if (IN_PROGRESS.has(latest?.status)) {
      if (latest.meta?.commitHash !== commit) throw new Error(`${target.name} already has a different deployment in progress.`);
      deploymentId = latest.id;
    } else if (LIVE_STATUSES.includes(latest?.status) && latest.meta?.commitHash === commit) {
      return;
    } else {
      if (!(await isCurrentMain())) return;
      ({ serviceInstanceDeployV2: deploymentId } = await railway(DEPLOY, { service: target.id, environment, commit }, `Deploy ${target.name}`));
    }
    if (!UUID.test(deploymentId)) throw new Error(`Railway did not return a deployment ID for ${target.name}.`);
    tell(`Watching ${target.name} deployment ${deploymentId} for ${commit.slice(0, 7)}.`);

    for (let attempt = 0; ; attempt++) {
      const { deployment } = await railway("query DeploymentStatus($id: String!) { deployment(id: $id) { status meta } }", { id: deploymentId }, `Read ${target.name} rollout status`);
      if (LIVE_STATUSES.includes(deployment?.status) && deployment.meta?.commitHash === commit) {
        tell(`${target.name} is live on ${commit.slice(0, 7)}.`);
        break;
      }
      if ((deployment && !IN_PROGRESS.has(deployment.status)) || attempt === 89) {
        throw new Error(`${target.name} did not become live on ${commit.slice(0, 7)} (${deployment?.status ?? "awaiting deployment"}).`);
      }
      await wait(10000);
    }
  }

  await deployTarget(agentOS);
  // Keep the workflow active until both rollouts settle, even if one fails.
  const rollouts = await Promise.allSettled(appServices.map(deployTarget));
  const failures = rollouts.filter(result => result.status === "rejected").map(result => result.reason);
  if (failures.length) {
    const message = failures.map(error => error instanceof Error ? error.message : String(error)).join("\n");
    throw new AggregateError(failures, message);
  }
}

if (import.meta.main) {
  await deployRailway().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
