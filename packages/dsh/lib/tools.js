/**
 * Model-facing tool definitions for the oh-my-team DSH adapter.
 *
 * Only the capabilities DSH does not already provide are registered here:
 * `team_plan`, `team_status`, `team_goal`, `team_worktree`. The native Team
 * tools (`team_task_*`) are deliberately absent — registering them again would
 * shadow the host's own rows.
 * @module oh-my-team-dsh/tools
 */

import { line } from './constants.js'
import { projectWorkstream, validatePlan } from './plan.js'
import {
  createTaskFromWorkstream,
  createWorktree,
  currentGoal,
  ensureGoal,
  listTasks,
  projectStatusRows,
} from './native.js'

/** Empty parameter schema shared by read-only tools. */
const NO_INPUT = { type: 'object', properties: {}, additionalProperties: false }

/**
 * Build the canonical output declaration for a tool that renders one text line.
 * @param properties - JSON Schema properties of the tool value.
 * @returns the output definition.
 */
function textOutput(properties) {
  return {
    schema: { type: 'object', additionalProperties: true, properties },
    render: (_args, value) => [{ type: 'text', text: String(value.summary) }],
  }
}

/** The `summary` field every tool value carries for the model. */
const SUMMARY = { type: 'string' }

/**
 * Render the compact plan projection used by the no-argument call.
 * @param ctx - plugin context.
 * @param agent - exact calling agent.
 * @param config - resolved adapter config.
 * @returns the projected plan and its rendered summary.
 */
function readPlanProjection(ctx, agent, config) {
  const tasks = listTasks(ctx, agent)
  const goal = currentGoal(ctx, agent)
  const goalText = goal?.objective ?? config.defaultGoal
  const workstreams = tasks.map(projectWorkstream)
  const acceptance = [...new Set(workstreams.flatMap((stream) => stream.planAcceptance))]
  const lines = [
    `goal: ${goalText || '(none)'}`,
    `phase: ${goal?.phase ?? '-'}`,
    ...(acceptance.length > 0 ? ['acceptance:', ...acceptance.map((entry) => `- ${entry}`)] : []),
  ]
  if (workstreams.length === 0) {
    lines.push('workstreams: none yet')
  } else {
    lines.push('workstreams:')
    for (const stream of workstreams) {
      lines.push(
        `- ${stream.role}: ${stream.title} (${stream.status})${
          stream.dependencies.length > 0 ? ` after ${stream.dependencies.join(',')}` : ''
        }`,
      )
    }
  }
  return { summary: lines.join('\n'), goal: goalText, workstreams }
}

/**
 * Register the retained tools on the calling context.
 *
 * The caller owns the disposers; this function returns them so the plugin can
 * release every registration from one `ctx.effect`.
 * @param ctx - plugin context with `tools`.
 * @param config - resolved adapter config.
 * @returns the list of registration disposers.
 */
export function registerTools(ctx, config) {
  const disposers = []

  disposers.push(ctx.tools.register({
    name: 'team_plan',
    description:
      'Create a plan on the native DSH Agent Teams board. Without arguments, read the plan projection back.',
    parameters: {
      type: 'object',
      properties: {
        goal: {
          type: 'string',
          description: 'The outcome this team must reach. Also becomes the session goal objective.',
        },
        acceptance: {
          type: 'array',
          items: { type: 'string' },
          description: 'How completion is checked. At most 20 entries.',
        },
        maxGoalRounds: {
          type: 'integer',
          description: 'Optional cap on automatic continuation rounds for the goal.',
        },
        workstreams: {
          type: 'array',
          description:
            'One entry per role. Each becomes a native Agent Teams task; dependencies name an earlier entry role.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              role: { type: 'string', description: 'Unique role name; reserved names are rejected.' },
              title: { type: 'string', description: 'Short task title.' },
              deliverable: { type: 'string', description: 'What this role must produce.' },
              acceptance: {
                type: 'array',
                items: { type: 'string' },
                description: 'Required non-empty acceptance list for this role.',
              },
              files: {
                type: 'array',
                items: { type: 'string' },
                description: 'Workspace-relative paths this role expects to modify.',
              },
              dependencies: {
                type: 'array',
                items: { type: 'string' },
                description: 'Roles that must complete first.',
              },
            },
            required: ['role', 'title', 'deliverable', 'acceptance'],
          },
        },
      },
      additionalProperties: false,
    },
    output: textOutput({ summary: SUMMARY, plan: { type: 'object', additionalProperties: true } }),
    async execute(args, exec) {
      const agent = exec.agent
      if (!agent) throw new Error('team_plan requires an owning agent session')

      if (!args || args.goal === undefined) {
        const projection = readPlanProjection(ctx, agent, config)
        return {
          summary: projection.summary,
          plan: { acceptance: [...new Set(projection.workstreams.flatMap((stream) => stream.planAcceptance))], workstreams: projection.workstreams },
        }
      }

      const errors = validatePlan(args)
      if (errors.length > 0) {
        return { summary: `team_plan: ${errors.length} error(s)\n- ${errors.join('\n- ')}` }
      }

      const goal = ensureGoal(ctx, agent, args.goal, args.maxGoalRounds)
      const created = []
      const roleToTaskId = new Map()
      for (const stream of args.workstreams) {
        const task = await createTaskFromWorkstream(
          ctx,
          agent,
          { ...stream, planAcceptance: args.acceptance },
          roleToTaskId,
          exec.signal,
        )
        roleToTaskId.set(stream.role, task.id)
        created.push(`${stream.role} -> task ${task.id}`)
      }

      return {
        summary: [
          `team_plan: created ${created.length} task(s)`,
          `goal: ${goal.objective} (${goal.phase}, revision ${goal.revision})`,
          ...created,
        ].join('\n'),
        goal: { id: String(goal.id), revision: goal.revision, phase: goal.phase },
        created,
      }
    },
  }))

  disposers.push(ctx.tools.register({
    name: 'team_status',
    description:
      'Read the native DSH Agent Teams board: status, readiness, owners, blockers, and write-scope warnings.',
    parameters: NO_INPUT,
    output: textOutput({
      summary: SUMMARY,
      tasks: { type: 'array', items: { type: 'object', additionalProperties: true } },
      warnings: { type: 'array', items: { type: 'string' } },
    }),
    execute(_args, exec) {
      const agent = exec.agent
      if (!agent) throw new Error('team_status requires an owning agent session')
      const rows = projectStatusRows(listTasks(ctx, agent))
      const goal = currentGoal(ctx, agent)
      const warnings = rows.flatMap((row) =>
        row.writeScopeWarnings.map((warning) => `${row.id}: ${warning}`),
      )
      const body = rows.length === 0
        ? 'team_status: the board is empty'
        : [
            `team_status: ${rows.length} task(s)${goal ? ` — goal ${goal.phase}` : ''}`,
            ...rows.map(
              (row) =>
                `- ${row.id} [${row.status}/${row.dshStatus}] ${row.subject}${
                  row.owner ? ` @${row.owner}` : ''
                }${row.ready ? '' : ' (not ready)'}${
                  row.blockedBy.length > 0 ? ` blockedBy ${row.blockedBy.join(',')}` : ''
                }`,
            ),
          ].join('\n')
      return {
        summary: warnings.length > 0 ? `${body}\nwarnings:\n- ${warnings.join('\n- ')}` : body,
        tasks: rows,
        warnings,
        goal: goal ? { id: String(goal.id), revision: goal.revision, phase: goal.phase } : null,
      }
    },
  }))

  disposers.push(ctx.tools.register({
    name: 'team_goal',
    description:
      'Read or create the session goal for this team. Without arguments it reports the current goal.',
    parameters: {
      type: 'object',
      properties: {
        objective: { type: 'string', description: 'Create this goal when none is active.' },
        maxGoalRounds: { type: 'integer', description: 'Optional cap on continuation rounds.' },
      },
      additionalProperties: false,
    },
    output: textOutput({ summary: SUMMARY, goal: { type: 'object', additionalProperties: true } }),
    execute(args, exec) {
      const agent = exec.agent
      if (!agent) throw new Error('team_goal requires an owning agent session')
      if (args?.objective === undefined) {
        const goal = currentGoal(ctx, agent)
        return goal
          ? {
              summary: `goal: ${goal.objective}\nphase=${goal.phase} revision=${goal.revision} rounds=${goal.roundsStarted}/${goal.maxGoalRounds}`,
              goal: { id: String(goal.id), revision: goal.revision, phase: goal.phase },
            }
          : { summary: 'goal: none', goal: {} }
      }
      const goal = ensureGoal(ctx, agent, args.objective, args.maxGoalRounds)
      return {
        summary: `goal: ${goal.objective}\nphase=${goal.phase} revision=${goal.revision}`,
        goal: { id: String(goal.id), revision: goal.revision, phase: goal.phase },
      }
    },
  }))

  disposers.push(ctx.tools.register({
    name: 'team_worktree',
    description:
      'Create an isolated Git worktree for one role through the native worktree service. It is recorded in the session log and reclaimed when the session is archived.',
    parameters: {
      type: 'object',
      properties: {
        branch: {
          type: 'string',
          description: 'Branch name for the new checkout, for example team/backend.',
        },
      },
      required: ['branch'],
      additionalProperties: false,
    },
    output: textOutput({
      summary: SUMMARY,
      path: { type: 'string' },
      branch: { type: 'string' },
      baseCommit: { type: 'string' },
    }),
    async execute(args, exec) {
      const agent = exec.agent
      if (!agent) throw new Error('team_worktree requires an owning agent session')
      const branch = line(args?.branch)
      if (!branch) throw new Error('branch is required')
      if (branch.length > 200) throw new Error('branch must be at most 200 characters')
      const created = await createWorktree(ctx, agent, branch, exec.signal)
      return {
        summary: `worktree: ${created.path}\nbranch=${created.branch} base=${created.baseCommit}`,
        path: created.path,
        branch: created.branch,
        baseCommit: created.baseCommit,
      }
    },
  }))

  return disposers
}

/** Report the tool names this bundle owns, for diagnostics and docs. */
export const TOOL_NAMES = [
  'team_plan', 'team_status', 'team_goal', 'team_worktree',
  'team_delegate', 'team_verify', 'team_merge', 'team_cleanup',
  'team_question', 'team_permission', 'team_memory',
]
