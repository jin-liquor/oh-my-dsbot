/**
 * Contract tests for the DSH adapter.
 *
 * These run in plain Node against fake native services, so they exercise the
 * bundle's real entry point without a running Harness. The fakes mirror the
 * verified service signatures: `listTasks(caller)`, `createTask(caller,
 * request)`, `updateTask(caller, request)`, `get(agent)`, `create(agent,
 * request)`, `worktrees.create(agent, request)`.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply } from '../index.js'
import { createTaskFromWorkstream, ensureGoal, projectStatusRows } from '../lib/native.js'
import { projectWorkstream, taskStatus, validatePlan } from '../lib/plan.js'

/** Minimal agent identity: DSH services only require `{ id }`. */
const AGENT = { id: 'ses_lead' }

/**
 * Build a fake context exposing the four injected services.
 * @param overrides - per-service replacements.
 * @returns the fake context and its recording arrays.
 */
function fakeContext(overrides = {}) {
  const registered = []
  const sections = []
  const tasks = []
  let nextTask = 1
  const goals = []
  let nextGoal = 1

  const agentTeams = {
    isEnabled: () => true,
    listTasks: () => tasks.filter((task) => task.status !== 'deleted'),
    getTask: (_agent, id) => tasks.find((task) => task.id === id),
    async createTask(_agent, request) {
      const id = `task-${nextTask++}`
      const task = {
        id,
        revision: 1,
        subject: request.subject,
        description: request.description,
        status: 'pending',
        blockedBy: [...(request.blockedBy ?? [])],
        writeScopes: [...(request.writeScopes ?? [])],
        ready: (request.blockedBy ?? []).length === 0,
        writeScopeWarnings: [],
      }
      tasks.push(task)
      return task
    },
    async updateTask(_agent, request) {
      const task = tasks.find((item) => item.id === request.taskId)
      if (!task) throw new Error(`unknown task ${request.taskId}`)
      if (task.revision !== request.expectedRevision) throw new Error('stale revision')
      if (request.action === 'complete') {
        task.status = 'completed'
        task.revision += 1
      }
      return task
    },
  }

  const ctx = {
    tools: {
      register(definition) {
        registered.push(definition)
        return () => {
          const index = registered.indexOf(definition)
          if (index >= 0) registered.splice(index, 1)
        }
      },
    },
    systemPrompt: {
      getSectionOrder: () => 2400,
      section(section) {
        sections.push(section)
        return () => sections.splice(sections.indexOf(section), 1)
      },
    },
    agentTeams,
    goals: {
      get: () => goals.at(-1),
      create(_agent, request) {
        const goal = {
          id: `goal-${nextGoal++}`,
          revision: 1,
          objective: request.objective,
          phase: 'active',
          maxGoalRounds: request.maxGoalRounds ?? 20,
          roundsStarted: 0,
        }
        goals.push(goal)
        return goal
      },
    },
    worktrees: {
      async create(_agent, request) {
        return {
          path: `/repo/.dsh/worktrees/${request.name}`,
          branch: request.name,
          baseCommit: 'abc123',
          repositoryRoot: '/repo',
        }
      },
    },
    ...overrides,
  }
  return { ctx, registered, sections, tasks, goals }
}

/** Run one registered tool by name with the fake agent. */
async function runTool(registered, name, args = {}) {
  const tool = registered.find((entry) => entry.name === name)
  assert.ok(tool, `tool ${name} is registered`)
  return tool.execute(args, { agent: AGENT, signal: new AbortController().signal })
}

test('apply registers the retained tools and the prompt section, then disposes them', () => {
  const { ctx, registered, sections } = fakeContext()
  const dispose = apply(ctx, {})

  assert.deepEqual(
    registered.map((tool) => tool.name).sort(),
    ['team_goal', 'team_plan', 'team_status', 'team_worktree'],
  )
  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, 'oh-my-team:board')

  dispose()
  assert.equal(registered.length, 0)
  assert.equal(sections.length, 0)
})

test('apply does not register native team_task_* tools', () => {
  const { ctx, registered } = fakeContext()
  apply(ctx, {})
  assert.equal(
    registered.some((tool) => tool.name.startsWith('team_task_')),
    false,
    'native Team tools must not be shadowed',
  )
})

test('promptSection: false skips the prompt section', () => {
  const { ctx, sections } = fakeContext()
  apply(ctx, { promptSection: false })
  assert.equal(sections.length, 0)
})

test('no Config schema is exported, so Cordis cannot validate a non-Standard schema', async () => {
  // Cordis calls Config['~standard'].validate, which a plain object cannot
  // provide; exporting one would fail activation with "reading 'validate'".
  const module = await import('../index.js')
  assert.equal(module.Config, undefined)
  assert.equal(typeof module.apply, 'function')
  assert.deepEqual(module.inject, ['tools', 'systemPrompt', 'agentTeams', 'goals'])
})

test('a malformed config object does not break apply', () => {
  const { ctx, registered, sections } = fakeContext()
  apply(ctx, { promptSection: 'nonsense', defaultGoal: 42 })
  assert.equal(registered.length, 4)
  assert.equal(sections.length, 1)
})

test('team_plan creates native tasks, records dependencies, and arms a goal', async () => {
  const { ctx, registered, tasks, goals } = fakeContext()
  apply(ctx, {})

  const result = await runTool(registered, 'team_plan', {
    goal: 'Ship the adapter',
    acceptance: ['tools registered'],
    workstreams: [
      {
        role: 'backend',
        title: 'Adapter',
        deliverable: 'Host half',
        acceptance: ['loads'],
        files: ['packages/dsh/index.js'],
      },
      {
        role: 'docs',
        title: 'Docs',
        deliverable: 'Detail page',
        acceptance: ['written'],
        dependencies: ['backend'],
      },
    ],
  })

  assert.match(result.summary, /created 2 task\(s\)/)
  assert.equal(tasks.length, 2)
  assert.deepEqual(tasks[1].blockedBy, ['task-1'])
  assert.equal(goals.length, 1)
  assert.equal(goals[0].objective, 'Ship the adapter')
})

test('team_plan rejects an invalid plan before creating anything', async () => {
  const { ctx, registered, tasks } = fakeContext()
  apply(ctx, {})

  const result = await runTool(registered, 'team_plan', {
    goal: '',
    acceptance: [],
    workstreams: [{ role: 'chief', title: 'x', deliverable: 'y', acceptance: ['z'] }],
  })

  assert.match(result.summary, /error\(s\)/)
  assert.equal(tasks.length, 0, 'no task is created for an invalid plan')
})

test('team_plan without arguments reads the projection back', async () => {
  const { ctx, registered } = fakeContext()
  apply(ctx, { defaultGoal: 'fallback' })
  await runTool(registered, 'team_plan', {
    goal: 'Ship',
    acceptance: ['a'],
    workstreams: [{ role: 'backend', title: 'T', deliverable: 'D', acceptance: ['a'] }],
  })

  const projection = await runTool(registered, 'team_plan')
  assert.match(projection.summary, /goal: Ship/)
  assert.match(projection.summary, /- backend: T \(planned\)/)
})

test('team_status maps native statuses and surfaces write-scope warnings', async () => {
  const { ctx, registered, tasks } = fakeContext()
  apply(ctx, {})
  await runTool(registered, 'team_plan', {
    goal: 'Ship',
    acceptance: ['a'],
    workstreams: [{ role: 'backend', title: 'T', deliverable: 'D', acceptance: ['a'] }],
  })
  tasks[0].status = 'in_progress'
  tasks[0].writeScopeWarnings = ['overlaps frontend']

  const status = await runTool(registered, 'team_status')
  assert.equal(status.tasks[0].status, 'running')
  assert.equal(status.tasks[0].dshStatus, 'in_progress')
  assert.deepEqual(status.warnings, ['task-1: overlaps frontend'])
  assert.match(status.summary, /warnings:/)
})

test('team_goal reports and creates a goal without replacing an active one', async () => {
  const { ctx, registered, goals } = fakeContext()
  apply(ctx, {})

  const empty = await runTool(registered, 'team_goal')
  assert.match(empty.summary, /goal: none/)

  const created = await runTool(registered, 'team_goal', { objective: 'Finish' })
  assert.match(created.summary, /phase=active/)

  const again = await runTool(registered, 'team_goal', { objective: 'Different' })
  assert.match(again.summary, /goal: Finish/)
  assert.equal(goals.length, 1, 'an active goal is reported, never replaced')
})

test('team_worktree delegates to the native service', async () => {
  const { ctx, registered } = fakeContext()
  apply(ctx, {})

  const result = await runTool(registered, 'team_worktree', { branch: 'team/backend' })
  assert.equal(result.branch, 'team/backend')
  assert.match(result.summary, /base=abc123/)
})

test('tools refuse a caller with no owning agent session', () => {
  const { ctx, registered } = fakeContext()
  apply(ctx, {})
  const tool = registered.find((entry) => entry.name === 'team_status')
  assert.throws(
    () => tool.execute({}, { agent: undefined, signal: new AbortController().signal }),
    /owning agent session/,
  )
})

test('a prompt section never breaks a model step when the board throws', () => {
  const { ctx, sections } = fakeContext({
    agentTeams: {
      isEnabled: () => {
        throw new Error('team mode unavailable')
      },
    },
  })
  apply(ctx, {})
  assert.equal(sections[0].text({ agent: AGENT }), '')
})

test('taskStatus maps every native status', () => {
  assert.equal(taskStatus({ status: 'completed', ready: true }), 'done')
  assert.equal(taskStatus({ status: 'in_progress', ready: true }), 'running')
  assert.equal(taskStatus({ status: 'deleted', ready: true }), 'blocked')
  assert.equal(taskStatus({ status: 'pending', ready: true }), 'planned')
  assert.equal(taskStatus({ status: 'pending', ready: false }), 'blocked')
})

test('validatePlan enforces reserved roles and duplicates', () => {
  const errors = validatePlan({
    goal: 'g',
    acceptance: ['a'],
    workstreams: [
      { role: 'backend', title: 't', deliverable: 'd', acceptance: ['a'] },
      { role: 'backend', title: 't', deliverable: 'd', acceptance: ['a'] },
    ],
  })
  assert.ok(errors.includes('duplicate workstream role: backend'))
})

test('projectWorkstream bounds model-controlled text', () => {
  const task = {
    id: 'task-1',
    revision: 1,
    subject: 's'.repeat(2_000),
    description: 'd'.repeat(10_000),
    status: 'pending',
    blockedBy: [],
    writeScopes: [],
    ready: true,
    writeScopeWarnings: [],
  }
  const stream = projectWorkstream(task)
  assert.ok(stream.title.length <= 500)
  assert.ok(stream.deliverable.length <= 4_000)
})

test('createTaskFromWorkstream rejects an unknown dependency role', async () => {
  const { ctx } = fakeContext()
  await assert.rejects(
    createTaskFromWorkstream(
      ctx,
      AGENT,
      {
        role: 'docs',
        title: 't',
        deliverable: 'd',
        acceptance: ['a'],
        dependencies: ['missing'],
      },
      new Map(),
      new AbortController().signal,
    ),
    /not an earlier workstream/,
  )
})

test('ensureGoal replaces a completed goal and reports an active one', () => {
  const { ctx, goals } = fakeContext()
  const first = ensureGoal(ctx, AGENT, 'one')
  assert.equal(first.phase, 'active')
  assert.equal(ensureGoal(ctx, AGENT, 'two').objective, 'one')

  goals[0].phase = 'complete'
  assert.equal(ensureGoal(ctx, AGENT, 'three').objective, 'three')
})

test('projectStatusRows bounds descriptions and keeps ids stable', () => {
  const rows = projectStatusRows([
    {
      id: 'task-7',
      revision: 3,
      subject: 'subject',
      description: 'x'.repeat(10_000),
      status: 'completed',
      blockedBy: ['task-1'],
      writeScopes: ['a'],
      ready: true,
      writeScopeWarnings: ['w'.repeat(10_000)],
    },
  ])
  assert.equal(rows[0].id, 'task-7')
  assert.equal(rows[0].status, 'done')
  assert.ok(rows[0].writeScopeWarnings[0].length <= 4_000)
})
