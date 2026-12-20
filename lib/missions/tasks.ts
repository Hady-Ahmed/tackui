import type { MissionPlanStep } from "./types";

export function isOpenTask(task: MissionPlanStep): boolean {
  return task.status !== "done" && task.status !== "cancelled";
}

/** Legacy snapshots have only step/status. Once upgraded, every task needs
 * an identity so dependencies and changes are unambiguous across cycles. */
export function taskPlanError(plan: readonly MissionPlanStep[]): string | null {
  if (!plan.some((task) => task.id !== undefined)) return null;
  const tasks = new Map<number, MissionPlanStep>();
  for (const task of plan) {
    if (task.id === undefined) return "Include id and priority on every task.";
    if (tasks.has(task.id)) return `Duplicate task id #${task.id}.`;
    tasks.set(task.id, task);
  }

  const visiting = new Set<number>();
  const checked = new Set<number>();
  function visit(id: number): string | null {
    if (checked.has(id)) return null;
    if (visiting.has(id)) return `Circular task dependency at #${id}.`;
    visiting.add(id);
    const task = tasks.get(id)!;
    for (const dep of task.depends_on ?? []) {
      const prerequisite = tasks.get(dep);
      if (!prerequisite) return `Task #${id} depends on missing task #${dep}.`;
      if (task.status !== "cancelled" && prerequisite.status === "cancelled") {
        return `Remove or replace cancelled dependency #${dep} on task #${id}.`;
      }
      if (["doing", "done"].includes(task.status) && prerequisite.status !== "done") {
        return `Task #${id} must wait until #${dep} is done.`;
      }
      const error = visit(dep);
      if (error) return error;
    }
    visiting.delete(id);
    checked.add(id);
    return null;
  }
  for (const id of tasks.keys()) {
    const error = visit(id);
    if (error) return error;
  }
  return null;
}

const priority = { high: 0, medium: 1, low: 2 };

export interface RankedTask {
  task: MissionPlanStep;
  ready: boolean;
  waitingOn: number[];
  overdue: boolean;
  /** A more urgent task this prerequisite unblocks, possibly indirectly. */
  promotedFor?: number;
}

/** Rank a validated snapshot for both the worker and Plan. A prerequisite
 * inherits the most urgent downstream work without changing its stored
 * priority. Explicitly blocked tasks don't propagate urgency. */
export function rankTasks(plan: readonly MissionPlanStep[], now = Date.now()): RankedTask[] {
  const tasks = new Map(plan.map((task) => [task.id, task]));
  const due = (task: MissionPlanStep) => task.due_at ? Date.parse(task.due_at) : Infinity;
  const overdue = (task: MissionPlanStep) => isOpenTask(task) && due(task) <= now;
  function urgency(a: MissionPlanStep, b: MissionPlanStep) {
    return Number(overdue(b)) - Number(overdue(a))
      || priority[a.priority ?? "medium"] - priority[b.priority ?? "medium"]
      || (due(a) === due(b) ? 0 : due(a) - due(b));
  }

  // Walk most urgent first. Each node and edge is visited at most once.
  const inherited = new Map<number, MissionPlanStep>();
  function promote(task: MissionPlanStep, source: MissionPlanStep) {
    if (task.id === undefined || inherited.has(task.id)
      || !isOpenTask(task) || task.status === "blocked") return;
    inherited.set(task.id, source);
    for (const id of task.depends_on ?? []) promote(tasks.get(id)!, source);
  }
  for (const task of [...plan].sort(urgency)) promote(task, task);

  const rows = plan.map((task): RankedTask => {
    const waitingOn = (task.depends_on ?? []).filter((id) => tasks.get(id)?.status !== "done");
    const source = task.id === undefined ? undefined : inherited.get(task.id);
    return {
      task, waitingOn,
      ready: isOpenTask(task) && task.status !== "blocked" && !waitingOn.length,
      overdue: overdue(task),
      ...(source && urgency(source, task) < 0 ? { promotedFor: source.id } : {}),
    };
  });
  if (!plan[0]?.id) return rows;
  const effective = (row: RankedTask) => row.promotedFor ? tasks.get(row.promotedFor)! : row.task;
  return rows.sort((a, b) =>
    Number(b.ready) - Number(a.ready)
    || Number(isOpenTask(b.task)) - Number(isOpenTask(a.task))
    || urgency(effective(a), effective(b))
    || Number(b.task.status === "doing") - Number(a.task.status === "doing"),
  );
}

/** Keep journal entries small and avoid copying free-form task text. */
export function describeTaskChanges(before: MissionPlanStep[], after: MissionPlanStep[]): string | undefined {
  const previous = new Map(before.map((task) => [task.id, task]));
  const changes: string[] = [];
  for (const task of after) {
    if (!task.id) continue;
    const old = previous.get(task.id);
    if (!old) {
      changes.push(`#${task.id} added (${task.priority})`);
      continue;
    }
    const updates: string[] = [];
    if (task.priority !== old.priority) updates.push(`${old.priority} → ${task.priority}`);
    if (task.status !== old.status) updates.push(task.status);
    if (task.due_at !== old.due_at) updates.push("deadline changed");
    if (String(task.depends_on ?? []) !== String(old.depends_on ?? [])) updates.push("dependencies changed");
    if (task.step !== old.step) updates.push("revised");
    if (updates.length) changes.push(`#${task.id} ${updates.join(", ")}`);
  }
  if (!changes.length) return undefined;
  const extra = changes.length > 4 ? ` +${changes.length - 4} more` : "";
  return changes.slice(0, 4).join(" · ") + extra;
}

/** The active task is the only one a guarded tool call may belong to.
 * No structured backlog or ambiguous concurrent work means a global pause. */
export function approvalTask(plan: MissionPlanStep[], now: number): number | undefined {
  const doing = plan.filter((task) => task.status === "doing");
  if (doing.length > 1) return undefined;
  return doing[0]?.id ?? rankTasks(plan, now).find((row) => row.ready)?.task.id;
}

/** Freeze the pending request and the dependency paths behind it. A late
 * owner response cannot authorize work in a cycle that never saw it. */
export function heldTaskError(before: MissionPlanStep[], after: MissionPlanStep[], id: number): string | null {
  const protectedIds = new Set([id]);
  for (let i = 0; i < before.length; i++) {
    const size = protectedIds.size;
    for (const task of before) {
      if (task.id && task.depends_on?.some((dep) => protectedIds.has(dep))) protectedIds.add(task.id);
    }
    if (protectedIds.size === size) break;
  }
  for (const task of before) {
    if (!task.id || !protectedIds.has(task.id)) continue;
    const next = after.find((item) => item.id === task.id);
    if (!next || next.status !== task.status || next.step !== task.step ||
        String(next.depends_on ?? []) !== String(task.depends_on ?? [])) {
      return `Keep task #${task.id} and its dependencies unchanged while #${id} awaits an answer.`;
    }
  }
  return null;
}
