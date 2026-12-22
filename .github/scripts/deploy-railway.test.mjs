import assert from "node:assert/strict";
import { test } from "node:test";
import { deployRailway } from "./deploy-railway.mjs";

const sha = "a".repeat(40);
const old = "b".repeat(40);
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const repository = "example/tackui";
const trigger = {
  head_sha: sha, event: "push", head_branch: "main", conclusion: "success",
  head_repository: { full_name: repository },
};
const names = { [id(3)]: "agent-builder", [id(4)]: "tackui", [id(5)]: "mission-worker" };
const env = {
  GITHUB_REPOSITORY: repository, GITHUB_TOKEN: "github-fixture",
  RAILWAY_AUTODEPLOY_ENABLED: "true", RAILWAY_PROJECT_TOKEN: "railway-fixture",
  RAILWAY_PROJECT_ID: id(1), RAILWAY_ENVIRONMENT_ID: id(2),
  RAILWAY_AGENTOS_SERVICE_ID: id(3), RAILWAY_WEB_SERVICE_ID: id(4), RAILWAY_WORKER_SERVICE_ID: id(5),
};

function fixture({ paths = ["lib/example.ts"], ci = {}, heads = [sha], current = old,
  currentStatus = "SUCCESS", latest = {}, rolloutStatus = () => "SUCCESS", tokenEnvironment = id(2) } = {}) {
  const githubReads = [];
  const deploys = [];
  const polls = [];
  const deploymentServices = new Map(Object.entries(latest).map(([service, record]) => [record.id, names[service]]));
  let headReads = 0;
  const reply = (data) => Response.json({ data });
  const recorded = (one) => ({ edges: [{ node: one }] });

  async function fetchImpl(url, options) {
    const parsed = new URL(url);
    if (parsed.hostname === "api.github.com") {
      githubReads.push(parsed.pathname);
      if (parsed.pathname.endsWith("/branches/main")) {
        return Response.json({ commit: { sha: heads[Math.min(headReads++, heads.length - 1)] } });
      }
      const workflow = parsed.pathname.split("/").at(-2);
      assert.ok(["ci.yml", "ci-python.yml"].includes(workflow));
      assert.equal(parsed.searchParams.get("head_sha"), sha);
      assert.equal(parsed.searchParams.get("event"), "push");
      return Response.json({ workflow_runs: ci[workflow] ?? [{ ...trigger, status: "completed" }] });
    }
    assert.equal(parsed.toString(), "https://backboard.railway.com/graphql/v2");
    assert.equal(options.headers["Project-Access-Token"], env.RAILWAY_PROJECT_TOKEN);
    assert.equal(options.redirect, "error");
    const { query, variables } = JSON.parse(options.body);
    if (query.includes("TokenScope")) return reply({ projectToken: { projectId: id(1), environmentId: tokenEnvironment } });
    if (query.includes("ServiceDeployments")) {
      const scope = { projectId: id(1), environmentId: id(2), serviceId: variables.service };
      assert.deepEqual(variables.input, scope);
      assert.deepEqual(variables.live, { ...scope, status: { in: ["SUCCESS", "SLEEPING"] } });
      const live = { id: id(10), status: currentStatus, meta: { commitHash: current } };
      return reply({
        serviceInstance: { serviceName: names[variables.service] },
        latest: recorded(latest[variables.service] ?? live), current: recorded(live),
      });
    }
    if (query.includes("DeployCommit")) {
      assert.equal(variables.commit, sha);
      assert.equal(variables.environment, id(2));
      const service = names[variables.service];
      const deploymentId = id(10 + deploys.push(service));
      deploymentServices.set(deploymentId, service);
      return reply({ serviceInstanceDeployV2: deploymentId });
    }
    assert.ok(query.includes("DeploymentStatus"));
    polls.push(variables.id);
    const status = await rolloutStatus(deploymentServices.get(variables.id));
    return reply({ deployment: { status, meta: { commitHash: sha } } });
  }

  const run = (overrides) => deployRailway({ env, trigger, fetchImpl, diff: () => paths, wait: async () => {}, tell: () => {}, ...overrides });
  return { run, deploys, polls, githubReads };
}

test("only a successful push workflow from this repository can enter an enabled gate", async () => {
  const f = fixture();
  await f.run({ env: { ...env, RAILWAY_AUTODEPLOY_ENABLED: "" } });
  await f.run({ trigger: { ...trigger, event: "pull_request" } });
  await f.run({ trigger: { ...trigger, head_branch: "feature" } });
  await f.run({ trigger: { ...trigger, head_repository: { full_name: "fork/tackui" } } });
  assert.deepEqual(f.githubReads, []);
  assert.deepEqual(f.deploys, []);
});

test("missing, failed, or still-running application CI never starts Railway", async () => {
  for (const workflow of ["ci.yml", "ci-python.yml"]) {
    for (const runs of [[], [{ ...trigger, conclusion: "failure", status: "completed" }], [{ ...trigger, status: "in_progress" }]]) {
      const f = fixture({ ci: { [workflow]: runs } });
      await f.run();
      assert.deepEqual(f.deploys, []);
    }
  }
});

test("green CI deploys only changed services and never queries Dependabot", async () => {
  const web = fixture();
  await web.run();
  assert.deepEqual(web.deploys, ["tackui", "mission-worker"]);
  assert.deepEqual(web.githubReads.filter(path => path.includes("/actions/")), [
    `/repos/${repository}/actions/workflows/ci.yml/runs`,
    `/repos/${repository}/actions/workflows/ci-python.yml/runs`,
  ]);

  const python = fixture({ paths: ["agent-builder/dispatcher.py"] });
  await python.run();
  assert.deepEqual(python.deploys, ["agent-builder"]);
});

test("AgentOS rolls out first, then TackUI and the worker roll out in parallel", { timeout: 2000 }, async () => {
  const agentOSPolling = Promise.withResolvers();
  const agentOSLive = Promise.withResolvers();
  const tackuiPolling = Promise.withResolvers();
  const workerPolling = Promise.withResolvers();
  const appServicesLive = Promise.withResolvers();
  const f = fixture({ rolloutStatus(service) {
    if (service === "agent-builder") {
      agentOSPolling.resolve();
      return agentOSLive.promise;
    }
    if (service === "tackui") tackuiPolling.resolve();
    if (service === "mission-worker") workerPolling.resolve();
    return appServicesLive.promise;
  } });
  const rollout = f.run({ diff: (base, candidate) => {
    assert.deepEqual([base, candidate], [old, sha]);
    return ["agent-builder/dispatcher.py", "lib/example.ts"];
  } });

  try {
    await agentOSPolling.promise;
    assert.deepEqual(f.deploys, ["agent-builder"]);
    agentOSLive.resolve("SUCCESS");
    await Promise.all([tackuiPolling.promise, workerPolling.promise]);
    assert.deepEqual(f.deploys.slice(1).sort(), ["mission-worker", "tackui"]);
  } finally {
    agentOSLive.resolve("SUCCESS");
    appServicesLive.resolve("SUCCESS");
    await rollout;
  }
});

test("a superseded commit cannot enter the gate or start a later service", async () => {
  const stale = fixture({ heads: [old] });
  await stale.run();
  assert.deepEqual(stale.deploys, []);

  const overtaken = fixture({ heads: [sha, sha, old] });
  await overtaken.run();
  assert.deepEqual(overtaken.deploys, ["tackui"]);
});

test("a repeated run skips an active commit and watches an existing rollout for that commit", async () => {
  for (const currentStatus of ["SUCCESS", "SLEEPING"]) {
    const active = fixture({ current: sha, currentStatus });
    await active.run();
    assert.deepEqual(active.deploys, []);
  }

  const deploying = fixture({ paths: ["agent-builder/dispatcher.py"], latest: {
    [id(3)]: { id: id(15), status: "BUILDING", meta: { commitHash: sha } },
  } });
  await deploying.run();
  assert.deepEqual(deploying.deploys, []);
  assert.deepEqual(deploying.polls, [id(15)]);
});

test("a token for a different environment cannot start a deployment", async () => {
  const f = fixture({ tokenEnvironment: id(9) });
  await assert.rejects(f.run(), /token does not match/);
  assert.deepEqual(f.deploys, []);
});

test("a failed AgentOS deployment leaves the later services alone", async () => {
  const f = fixture({ paths: ["agent-builder/dispatcher.py", "lib/example.ts"], rolloutStatus: () => "FAILED" });
  await assert.rejects(f.run(), /agent-builder did not become live/);
  assert.deepEqual(f.deploys, ["agent-builder"]);
});

test("a failed TackUI deployment still waits for the worker to finish", async () => {
  const messages = [];
  const f = fixture({ async rolloutStatus(service) {
    if (service === "tackui") return "FAILED";
    await new Promise(resolve => setImmediate(resolve));
    return "SUCCESS";
  } });
  await assert.rejects(f.run({ tell: message => messages.push(message) }), /tackui did not become live/);
  assert.ok(messages.some(message => message.startsWith("mission-worker is live")));
});
