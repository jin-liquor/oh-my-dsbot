/**
 * Native-service access for the oh-my-team DSH adapter.
 *
 * Every helper here takes the exact live `Agent` as its first argument, matching
 * the DSH services. Nothing in this module is optional-safe by hiding a missing
 * service: a caller that requires a service injects it, and a helper that can
 * degrade returns an explicit unavailable result.
 * @module oh-my-team-dsh/native
 */

import { MAX_ITEMS, bounded, line } from './constants.js'
import { taskStatus } from './plan.js'

/**
 * Read the live native task board for one agent.
 * @param ctx - plugin context carrying `agentTeams`.
 * @param agent - the exact calling agent.
 * @returns the native task views, or an empty list when Team mode is off.
 */
export function listTasks(ctx, agent) {
  const teams = ctx.agentTeams
  if (!teams) throw new Error('Agent Teams is unavailable in this composition')
  if (!teams.isEnabled(agent)) return []
  return teams.listTasks(agent)
}

/**
 * Report whether the shared task board is available to this agent.
 *
 * Writing needs Team mode; reading an empty board does not distinguish "no
 * tasks yet" from "Team mode off", so callers that write ask first and can name
 * the actual cause instead of surfacing a bare service error.
 * @param ctx - plugin context carrying `agentTeams`.
 * @param agent - the exact calling agent.
 * @returns true when the board accepts mutations.
 */
export function teamEnabled(ctx, agent) {
  return ctx.agentTeams ? ctx.agentTeams.isEnabled(agent) : false
}

/** The one place that explains how to turn the board on, used by every writer. */
export const TEAM_MODE_HINT =
  'Enable Agent Teams for this Session first: open the model and reasoning menu in the composer and turn on "Use Agent Teams". ' +
  'The task board is stored in that Session log, so it refuses writes while the Session has Team mode off.'

/**
 * Read one native task.
 * @param ctx - plugin context carrying `agentTeams`.
 * @param agent - the exact calling agent.
 * @param id - team-local task id.
 * @returns the task view.
 */
export function getTask(ctx, agent, id) {
  const teams = ctx.agentTeams
  if (!teams) throw new Error('Agent Teams is unavailable in this composition')
  return teams.getTask(agent, id)
}

/**
 * Create one native task from a workstream.
 *
 * `blockedBy` is resolved from the roles of tasks created earlier in the same
 * call, so a model can express dependencies by role instead of by opaque id.
 * @param ctx - plugin context carrying `agentTeams`.
 * @param agent - the exact calling agent.
 * @param stream - validated workstream.
 * @param roleToTaskId - ids assigned so far in this call.
 * @param signal - cancellation.
 * @returns the created task view.
 */
export async function createTaskFromWorkstream(
  ctx,
  agent,
  stream,
  roleToTaskId,
  signal,
) {
  const blockedBy = []
  for (const role of stream.dependencies ?? []) {
    const id = roleToTaskId.get(role)
    if (id === undefined) {
      throw new Error(
        `workstream ${stream.role} depends on ${role}, which is not an earlier workstream`,
      )
    }
    blockedBy.push(id)
  }
  // Check the mode before the loop's first write so the model gets the cause and
  // the fix instead of the service's bare refusal.
  if (!teamEnabled(ctx, agent)) throw new Error(TEAM_MODE_HINT)
  const writeScopes = (stream.files ?? []).slice(0, MAX_ITEMS).map((entry) => line(entry))
  const acceptance = (stream.acceptance ?? []).slice(0, MAX_ITEMS).map((entry) => line(entry))
  const planAcceptance = (stream.planAcceptance ?? []).slice(0, MAX_ITEMS).map((entry) => line(entry))
  const description = [
    bounded(stream.deliverable),
    ...(acceptance.length > 0 ? ['', 'Acceptance criteria:', ...acceptance.map((entry) => `- ${entry}`)] : []),
    ...(planAcceptance.length > 0 ? ['', 'Plan acceptance criteria:', ...planAcceptance.map((entry) => `- ${entry}`)] : []),
  ].join('\n')
  return ctx.agentTeams.createTask(
    agent,
    {
      // A new native task is unowned, so the role has no home in the task view.
      // Keeping it in the subject makes the board readable and lets the plan
      // projection recover the role before a teammate claims the task.
      subject: `${line(stream.role)}: ${line(stream.title)}`,
      description: bounded(description),
      ...(blockedBy.length > 0 ? { blockedBy } : {}),
      ...(writeScopes.length > 0 ? { writeScopes } : {}),
    },
    signal,
  )
}

/**
 * Complete one native task through the compare-and-set action.
 * @param ctx - plugin context carrying `agentTeams`.
 * @param agent - the exact calling agent.
 * @param task - the task view whose revision is the precondition.
 * @param signal - cancellation.
 * @returns the committed task view.
 */
export async function completeTask(ctx, agent, task, signal) {
  return ctx.agentTeams.updateTask(
    agent,
    { taskId: task.id, expectedRevision: task.revision, action: 'complete' },
    signal,
  )
}

/**
 * Read the current goal for one agent without throwing when none exists.
 * @param ctx - plugin context carrying `goals`.
 * @param agent - the exact calling agent.
 * @returns the goal view, or undefined.
 */
export function currentGoal(ctx, agent) {
  if (!ctx.goals) return undefined
  return ctx.goals.get(agent)
}

/**
 * Create a goal, treating an existing active goal as already satisfied.
 *
 * A goal is a durable continuation contract: a completed goal may be replaced,
 * but an active one must be paused or resumed instead. Reporting the existing
 * goal is the only behavior that never loses work.
 * @param ctx - plugin context carrying `goals`.
 * @param agent - the exact calling agent.
 * @param objective - bounded objective text.
 * @param maxGoalRounds - optional round cap.
 * @returns the created or existing goal view.
 */
export function ensureGoal(ctx, agent, objective, maxGoalRounds) {
  if (!ctx.goals) throw new Error('goals are unavailable in this composition')
  const existing = ctx.goals.get(agent)
  if (existing && existing.phase !== 'complete') return existing
  return ctx.goals.create(agent, {
    objective: bounded(objective, 2_000),
    ...(maxGoalRounds === undefined ? {} : { maxGoalRounds }),
  })
}

/**
 * Create a retained worktree for one role through the native service.
 *
 * The native service pins a base commit, records the creation in the session
 * log, and reclaims the checkout when the session is archived, so this adapter
 * never runs `git worktree` itself.
 * @param ctx - plugin context carrying `worktrees`.
 * @param agent - the exact calling agent, whose directory selects the repository.
 * @param branch - branch name for the new checkout.
 * @param signal - cancellation.
 * @returns the created worktree facts.
 */
export async function createWorktree(ctx, agent, branch, signal) {
  if (!ctx.worktrees) throw new Error('worktrees are unavailable in this composition')
  return ctx.worktrees.create(agent, { name: branch }, signal)
}

/**
 * Project the board into the compact status rows the model reads.
 * @param tasks - native task views.
 * @returns one plain object per task.
 */
export function projectStatusRows(tasks) {
  return tasks.map((task) => ({
    id: String(task.id),
    revision: task.revision,
    subject: line(task.subject),
    status: taskStatus(task),
    dshStatus: task.status,
    ready: task.ready,
    owner: task.ownerName ?? task.ownerId ?? null,
    blockedBy: (task.blockedBy ?? []).map((id) => String(id)),
    writeScopes: (task.writeScopes ?? []).map((scope) => line(scope)),
    writeScopeWarnings: (task.writeScopeWarnings ?? []).map((warning) => bounded(warning)),
  }))
}
