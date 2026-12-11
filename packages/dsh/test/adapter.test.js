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
import {
  TEAM_MODE_HINT,
  createTaskFromWorkstream,
  ensureGoal,
  projectStatusRows,
  teamEnabled,
} from '../lib/native.js'
import { projectWorkstream, taskStatus, validatePlan } from '../lib/plan.js'

/** Minimal agent identity: DSH services only require `{ id }`. */
const AGENT = { id: 'ses_lead', session: { id: 'ses_lead' } }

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
      if (request.action === 'reassign') {
        task.status = 'in_progress'
        task.ownerId = request.owner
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
    [
      'team_cleanup', 'team_delegate', 'team_goal', 'team_memory', 'team_merge',
      'team_permission', 'team_plan', 'team_question', 'team_status', 'team_verify', 'team_worktree',
    ],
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
  assert.deepEqual(module.inject, ['tools', 'systemPrompt', 'agentTeams', 'goals', 'worktrees', 'subagents', 'fs'])
})

test('a malformed config object does not break apply', () => {
  const { ctx, registered, sections } = fakeContext()
  apply(ctx, { promptSection: 'nonsense', defaultGoal: 42 })
  assert.equal(registered.length, 11)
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
  assert.match(tasks[0].description, /Acceptance criteria:\n- loads/)
  assert.deepEqual(projectWorkstream(tasks[0]).acceptance, ['loads'])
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

test('team_plan rejects an invalid dependency before creating a goal or task', async () => {
  const { ctx, registered, tasks, goals } = fakeContext()
  apply(ctx, {})

  const result = await runTool(registered, 'team_plan', {
    goal: 'Ship',
    acceptance: ['tests pass'],
    workstreams: [
      { role: 'backend', title: 'Backend', deliverable: 'API', acceptance: ['builds'], dependencies: ['frontend'] },
      { role: 'frontend', title: 'Frontend', deliverable: 'UI', acceptance: ['renders'] },
    ],
  })

  assert.match(result.summary, /must name an earlier role/)
  assert.equal(tasks.length, 0)
  assert.equal(goals.length, 0)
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
  assert.deepEqual(projection.plan.acceptance, ['a'])
  assert.deepEqual(projection.plan.workstreams[0].acceptance, ['a'])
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

test('team_delegate starts a native subagent, assigns its task, collects its result and disposes it', async () => {
  const { ctx, registered, tasks } = fakeContext()
  let spec
  let disposed = false
  ctx.get = (key) => key === 'agents' ? { get: (id) => id === AGENT.id ? AGENT : undefined } : undefined
  ctx.subagents = {
    rootOf: (agent) => agent,
    async startActivation(value) {
      spec = value
      return {
        childId: 'ses_worker',
        name: 'backend',
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'implemented' }] }),
        async dispose() { disposed = true },
      }
    },
  }
  const dispose = apply(ctx, {})
  await runTool(registered, 'team_plan', {
    goal: 'Ship feature',
    acceptance: ['verified'],
    workstreams: [{ role: 'backend', title: 'Implement backend', deliverable: 'Code', acceptance: ['works'] }],
  })
  const result = await runTool(registered, 'team_delegate', { taskId: tasks[0].id, agentPreset: 'backend-preset' })
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.delivery, 'caller')
  assert.equal(spec.agentPreset, 'backend-preset')
  assert.equal(tasks[0].ownerId, 'ses_worker')
  assert.equal(tasks[0].status, 'in_progress')
  assert.equal(result.result, 'implemented')
  assert.equal(disposed, true)
  dispose()
})

test('team_verify runs acceptance argv under native sandbox policy before completing a task', async () => {
  const { ctx, registered, tasks } = fakeContext()
  const fsService = {
    async resolve(target) { return { path: target } },
    async stat() { return { type: 'directory' } },
    contains(parent, child) { return child.path === parent.path || child.path.startsWith(`${parent.path}\\\\`) },
    processPath(target) { return target.path },
  }
  ctx.get = (key) => key === 'agents' ? { get: (id) => id === AGENT.id ? AGENT : undefined } : key === 'fs' ? fsService : undefined
  ctx.subagents = { rootOf: (agent) => agent }
  ctx.subprocess = {
    resolveExecutable: async (command) => `C:\\tools\\${command}.exe`,
    spawn: (spec) => {
      assert.deepEqual(spec.argv, ['C:\\tools\\git.exe', 'status', '--short'])
      assert.equal(spec.cwd, 'C:\\repo')
      return {
        done: Promise.resolve({ exitCode: 0, signal: null }),
        waitForExit: async () => {},
        collected: { stdout: { readFrom: () => ({ text: 'clean' }) }, stderr: { readFrom: () => ({ text: '' }) } },
        terminate: async () => {},
      }
    },
  }
  ctx.sandboxPolicy = { resolve: () => ({ mode: 'workspace-write', workspaceRoot: 'C:\\repo' }) }
  ctx.sandbox = { confine: async (argv, policy) => ({ argv, enforcement: 'full', policy }) }
  const dispose = apply(ctx, {})
  await runTool(registered, 'team_plan', {
    goal: 'Ship feature', acceptance: ['verified'],
    workstreams: [{ role: 'backend', title: 'Implement backend', deliverable: 'Code', acceptance: ['works'] }],
  })
  await ctx.agentTeams.updateTask(AGENT, { taskId: tasks[0].id, expectedRevision: tasks[0].revision, action: 'reassign', owner: 'ses_worker' })
  const result = await runTool(registered, 'team_verify', { taskId: tasks[0].id, cwd: 'C:\\repo', commands: [['git', 'status', '--short']] })
  assert.equal(result.passed, true)
  assert.equal(tasks[0].status, 'completed')
  dispose()
})

test('team_memory persists bounded notes with DSH filesystem version guards', async () => {
  const { ctx, registered } = fakeContext()
  let content
  let version = 0
  const fsService = {
    async lstat(targetPath) {
      if (targetPath === '.oh-my-team') return { type: 'directory', version: 'root' }
      return content === undefined ? undefined : { type: 'file', version }
    },
    async resolve(targetPath) { return { targetKey: targetPath, displayPath: targetPath } },
    async stat() { return content === undefined ? undefined : { type: 'file', size: content.length, version } },
    async readText() { return content },
    async writeText(_target, value, expected) {
      assert.equal(expected.kind, content === undefined ? 'createIfAbsent' : 'replaceIfVersion')
      content = value
      version += 1
    },
  }
  ctx.get = (key) => key === 'agents' ? { get: (id) => id === AGENT.id ? AGENT : undefined } : key === 'fs' ? fsService : undefined
  ctx.subagents = { rootOf: (agent) => agent }
  ctx.sandboxPolicy = { resolve: () => ({ mode: 'workspace-write', workspaceRoot: 'C:\\repo' }) }
  const dispose = apply(ctx, {})
  const saved = await runTool(registered, 'team_memory', { action: 'add', cwd: 'C:\\repo', scope: 'role', role: 'backend', text: `Keep${String.fromCharCode(10)}API stable` })
  const read = await runTool(registered, 'team_memory', { action: 'read', cwd: 'C:\\repo', scope: 'role', role: 'backend' })
  assert.match(saved.summary, /saved/)
  assert.equal(read.entries.length, 1)
  assert.equal(read.entries[0].text, 'Keep API stable')
  dispose()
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

test('projectWorkstream keeps the planned role when a teammate claims the task', () => {
  const projected = projectWorkstream({
    id: 'task-1',
    subject: 'backend: API implementation',
    ownerName: 'Backend Agent',
    description: 'Build the API',
    status: 'in_progress',
    blockedBy: [],
    writeScopes: [],
    ready: true,
  })
  assert.equal(projected.role, 'backend')
  assert.equal(projected.title, 'API implementation')
})

test('projectWorkstream bounds model-controlled text', () => {
  const task = {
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

test('writing tasks explains how to enable Team mode instead of surfacing a bare refusal', async () => {
  const { ctx } = fakeContext({ agentTeams: { isEnabled: () => false } })
  await assert.rejects(
    createTaskFromWorkstream(
      ctx,
      AGENT,
      { role: 'backend', title: 't', deliverable: 'd', acceptance: ['a'] },
      new Map(),
      new AbortController().signal,
    ),
    (error) => error.message === TEAM_MODE_HINT,
  )
})

test('teamEnabled reports the native mode', () => {
  assert.equal(teamEnabled(fakeContext().ctx, AGENT), true)
  assert.equal(teamEnabled(fakeContext({ agentTeams: { isEnabled: () => false } }).ctx, AGENT), false)
  assert.equal(teamEnabled({ agentTeams: undefined }, AGENT), false)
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
