import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { line, bounded } from './constants.js'
import { projectWorkstream } from './plan.js'
import { getTask, listTasks } from './native.js'

const MAX_OUTPUT = 64 * 1024
const MAX_COMMANDS = 20

function assertLiveAgent(ctx, agent) {
  if (!agent || ctx.get('agents')?.get(agent.id) !== agent) {
    throw new Error('This operation requires the exact live calling agent')
  }
  if (!ctx.subagents || ctx.subagents.rootOf(agent) !== agent) {
    throw new Error('This operation requires the live Team Lead; delegated agents cannot manage the team')
  }
}

const MEMORY_PATH = '.oh-my-team/dsh-memory.json'
const memoryLocks = new Map()

async function withMemoryLock(key, body) {
  const previous = memoryLocks.get(key) ?? Promise.resolve()
  let release
  const held = new Promise((resolve) => { release = resolve })
  const tail = previous.then(() => held)
  memoryLocks.set(key, tail)
  await previous
  try { return await body() } finally {
    release()
    if (memoryLocks.get(key) === tail) memoryLocks.delete(key)
  }
}

async function accessMemory(ctx, agent, cwd, signal) {
  const fsService = ctx.get('fs')
  if (!fsService) throw new Error('Native DSH filesystem service is unavailable')
  if (!path.isAbsolute(cwd)) throw new Error('Memory cwd must be an absolute project directory')
  const rootInfo = await fsService.lstat('.oh-my-team', { cwd }, signal)
  if (!rootInfo || rootInfo.type !== 'directory') throw new Error('Expected a real .oh-my-team project directory; initialize the project first')
  const leafInfo = await fsService.lstat(MEMORY_PATH, { cwd }, signal)
  if (leafInfo && leafInfo.type !== 'file') throw new Error('Team memory target must be a regular file; symlinks and other paths are refused')
  const target = await fsService.resolve(MEMORY_PATH, { cwd, signal })
  const info = leafInfo ? await fsService.stat(target, signal) : undefined
  if (leafInfo && (!info || info.type !== 'file')) throw new Error('Team memory file changed during access')
  let data = { version: 1, entries: [] }
  if (info) {
    if ((info.size ?? 0) > 32_768) throw new Error('Team memory file exceeds 32 KiB')
    const raw = await fsService.readText(target, signal)
    data = JSON.parse(raw)
    if (!data || data.version !== 1 || !Array.isArray(data.entries) || data.entries.length > 100) {
      throw new Error('Team memory file has an invalid format')
    }
  }
  return { fsService, target, info, data }
}

async function saveMemory(ctx, agent, state, signal) {
  const { fsService, target, info, data } = state
  const content = JSON.stringify(data, null, 2) + String.fromCharCode(10)
  if (new TextEncoder().encode(content).byteLength > 32_768) throw new Error('Team memory is full; remove an old entry first')
  if (!ctx.sandboxPolicy) throw new Error('Native DSH sandbox policy is required for memory writes')
  const policy = ctx.sandboxPolicy.resolve({ session: agent.session })
  await fsService.writeText(target, content, info
    ? { kind: 'replaceIfVersion', version: info.version }
    : { kind: 'createIfAbsent' }, signal, policy)
}

function memoryScope(value, role) {
  const scope = value === 'role' ? 'role' : 'team'
  if (scope === 'role' && !/^[a-z][a-z0-9_-]{0,31}$/.test(role ?? '')) throw new Error('Role memory requires a lowercase role id')
  return { scope, ...(scope === 'role' ? { role } : {}) }
}

function textFromBlocks(blocks) {
  return (blocks ?? []).map((block) => block?.type === 'text' ? block.text : `[${block?.type ?? 'content'}]`).join(String.fromCharCode(10))
}

function approvalQuestion(detail) {
  return {
    id: 'confirm',
    question: 'Allow this team operation?',
    detail: bounded(detail, 2_000),
    options: [
      { label: 'Allow once', description: 'Run this operation once.' },
      { label: 'Reject', description: 'Do not run this operation.' },
    ],
    intent: { kind: 'approval', approve: 'Allow once', reject: 'Reject' },
  }
}

async function askApproval(ctx, agent, detail, signal) {
  const questions = ctx.get('userQuestions')
  if (!questions) throw new Error('Native user-questions service is unavailable; operation refused')
  const answer = await questions.ask({ agent, questions: [approvalQuestion(detail)], signal })
  const item = answer.answers?.find((entry) => entry.id === 'confirm')
  if (!item || item.selected?.[0] !== 'Allow once') throw new Error('Operation was rejected by the user')
}

async function resolveConfinedCwd(ctx, policy, cwd, signal) {
  const fsService = ctx.get('fs')
  if (!fsService) throw new Error('Native DSH filesystem service is required to validate command cwd')
  const target = await fsService.resolve(cwd, { signal })
  const info = await fsService.stat(target, signal)
  if (!info || info.type !== 'directory') throw new Error('Command cwd must be an existing directory')
  if (policy.mode !== 'danger-full-access') {
    const roots = [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])]
    let allowed = false
    for (const root of roots) {
      const rootTarget = await fsService.resolve(root, { signal })
      if (fsService.contains(rootTarget, target)) { allowed = true; break }
    }
    if (!allowed) throw new Error('Command cwd must be inside the session workspace or an explicitly allowed root')
  }
  return fsService.processPath(target)
}

async function runConfined(ctx, agent, argv, cwd, signal) {
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > 64 || argv.some((part) => typeof part !== 'string' || part.length > 4_000)) {
    throw new Error('Each command must contain 1–64 bounded argv strings')
  }
  if (!ctx.subprocess || !ctx.sandbox || !ctx.sandboxPolicy) {
    throw new Error('Native subprocess sandbox services are unavailable; command refused')
  }
  const executable = await ctx.subprocess.resolveExecutable(argv[0], undefined, signal)
  const policy = ctx.sandboxPolicy.resolve({ session: agent.session })
  const processCwd = await resolveConfinedCwd(ctx, policy, cwd, signal)
  const confined = await ctx.sandbox.confine([executable, ...argv.slice(1)], policy, signal)
  const handle = ctx.subprocess.spawn({
    argv: confined.argv,
    cwd: processCwd,
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: MAX_OUTPUT },
      stderr: { maxBytes: MAX_OUTPUT },
    },
    graceMs: 3_000,
    signal,
  })
  try {
    const outcome = await handle.done
    await handle.waitForExit()
    const stdout = handle.collected.stdout?.readFrom(0).text ?? ''
    const stderr = handle.collected.stderr?.readFrom(0).text ?? ''
    return { ...outcome, stdout: bounded(stdout, MAX_OUTPUT), stderr: bounded(stderr, MAX_OUTPUT), enforcement: confined.enforcement }
  } finally {
    if (handle.done) await handle.terminate().catch(() => {})
  }
}

export function registerWorkflowTools(ctx) {
  const disposers = []

  disposers.push(ctx.tools.register({
    name: 'team_delegate',
    description: 'Run one ready native Agent Teams task as a role-specific DSH subagent, optionally in a native worktree, and return its final result.',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', maxLength: 80 },
        agentPreset: { type: 'string', maxLength: 100, description: 'Optional registered DSH child preset for this role.' },
        branch: { type: 'string', maxLength: 200, description: 'Optional Git worktree branch name; uses the native worktree service.' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object', additionalProperties: true, properties: { summary: { type: 'string' }, childId: { type: 'string' }, result: { type: 'string' }, worktree: { type: 'string' } } }, render: (_args, value) => [{ type: 'text', text: value.summary }] },
    async execute(args, exec) {
      const agent = exec.agent
      assertLiveAgent(ctx, agent)
      if (!ctx.subagents) throw new Error('Native subagent runtime is unavailable')
      const task = getTask(ctx, agent, line(args.taskId))
      if (task.status !== 'pending' || !task.ready) throw new Error(`Task ${task.id} must be pending and ready`)
      const workstream = projectWorkstream(task)
      const role = workstream.role === 'unassigned' ? 'worker' : workstream.role
      const prompt = [
        `Role: ${role}`,
        `Task: ${workstream.title}`,
        `Native task id: ${task.id}`,
        'The Team Lead owns final acceptance; do not mark the task complete yourself.',
        `Deliverable: ${workstream.deliverable}`,
        ...(workstream.acceptance.length ? ['Acceptance criteria:', ...workstream.acceptance.map((item) => `- ${item}`)] : []),
        ...(workstream.planAcceptance.length ? ['Team acceptance:', ...workstream.planAcceptance.map((item) => `- ${item}`)] : []),
        ...(workstream.files.length ? [`Write scope (advisory): ${workstream.files.join(', ')}`] : []),
        'Complete the assigned task and return a concise report of changes, validation, and any blockers.',
      ].join(String.fromCharCode(10))
      let cwd
      let worktree
      if (args.branch) {
        if (!ctx.worktrees) throw new Error('Native worktree service is unavailable')
        worktree = await ctx.worktrees.create(agent, { name: line(args.branch) }, exec.signal)
        cwd = worktree.path
      }
      const safeName = role.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
      const activation = await ctx.subagents.startActivation({
        provider: 'spawn',
        parent: agent,
        label: line(role),
        ...(safeName && !/^[0-9]/.test(safeName) && safeName !== 'lead' ? { name: safeName } : {}),
        prompt: [{ type: 'text', text: bounded(prompt, 8_000) }],
        ...(args.agentPreset ? { agentPreset: line(args.agentPreset) } : {}),
        ...(cwd ? { cwd } : {}),
        signal: exec.signal,
        delivery: 'caller',
      })
      try {
        await ctx.agentTeams.updateTask(agent, {
          taskId: task.id,
          expectedRevision: task.revision,
          action: 'reassign',
          owner: String(activation.childId),
        }, exec.signal)
        let result
        try {
          result = await activation.result
        } catch (error) {
          const current = getTask(ctx, agent, task.id)
          if (current.status === 'in_progress') {
            await ctx.agentTeams.updateTask(agent, { taskId: current.id, expectedRevision: current.revision, action: 'release' }, exec.signal)
          }
          throw error
        }
        if (result.stopReason !== 'completed') {
          const current = getTask(ctx, agent, task.id)
          if (current.status === 'in_progress') {
            await ctx.agentTeams.updateTask(agent, { taskId: current.id, expectedRevision: current.revision, action: 'release' }, exec.signal)
          }
        }
        return {
          summary: `team_delegate: ${activation.name} finished task ${task.id} (${result.stopReason})${String.fromCharCode(10)}${bounded(textFromBlocks(result.output), MAX_OUTPUT)}${result.diagnostic ? `${String.fromCharCode(10)}Diagnostic: ${bounded(result.diagnostic, 2_000)}` : ''}`,
          childId: String(activation.childId),
          result: bounded(textFromBlocks(result.output), MAX_OUTPUT),
          ...(worktree ? { worktree: worktree.path } : {}),
          stopReason: result.stopReason,
          diagnostic: result.diagnostic,
        }
      } finally {
        await activation.dispose().catch(() => {})
      }
    },
  }))

  disposers.push(ctx.tools.register({
    name: 'team_verify',
    description: 'Run bounded acceptance argv commands under the current DSH sandbox policy and complete the matching native task only when every command exits successfully.',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', maxLength: 80 },
        cwd: { type: 'string', maxLength: 2_000, description: 'Absolute directory in which to run acceptance commands.' },
        commands: { type: 'array', minItems: 1, maxItems: MAX_COMMANDS, items: { type: 'array', minItems: 1, maxItems: 64, items: { type: 'string', maxLength: 4_000 } } },
      },
      required: ['taskId', 'cwd', 'commands'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object', additionalProperties: true, properties: { summary: { type: 'string' }, passed: { type: 'boolean' }, results: { type: 'array', items: { type: 'object', additionalProperties: true } } } }, render: (_args, value) => [{ type: 'text', text: value.summary }] },
    async execute(args, exec) {
      const agent = exec.agent
      assertLiveAgent(ctx, agent)
      if (!Array.isArray(args.commands) || args.commands.length === 0 || args.commands.length > MAX_COMMANDS) throw new Error(`Provide 1–${MAX_COMMANDS} acceptance commands`)
      const task = getTask(ctx, agent, line(args.taskId))
      if (task.status !== 'in_progress') throw new Error(`Task ${task.id} must be in progress before acceptance`)
      const cwd = String(args.cwd ?? '').trim()
      if (!path.isAbsolute(cwd)) throw new Error('Acceptance command cwd must be an absolute path')
      const results = []
      for (const argv of args.commands) {
        exec.signal.throwIfAborted()
        const result = await runConfined(ctx, agent, argv, cwd, exec.signal)
        results.push({ argv, exitCode: result.exitCode, signal: result.signal, stdout: result.stdout, stderr: result.stderr, enforcement: result.enforcement })
        if (result.exitCode !== 0 || result.signal) {
          return { summary: `team_verify: failed (${result.exitCode ?? result.signal})${String.fromCharCode(10)}${result.stderr || result.stdout}`, passed: false, results }
        }
      }
      const current = getTask(ctx, agent, task.id)
      const complete = await ctx.agentTeams.updateTask(agent, { taskId: current.id, expectedRevision: current.revision, action: 'complete' }, exec.signal)
      return { summary: `team_verify: ${complete.id} passed ${results.length} command(s) and is complete`, passed: true, results }
    },
  }))

  disposers.push(ctx.tools.register({
    name: 'team_merge',
    description: 'Validate and merge a completed worktree branch into the specified repository under DSH sandbox policy, after a one-time native user approval.',
    parameters: {
      type: 'object',
      properties: {
        branch: { type: 'string', maxLength: 200 },
        cwd: { type: 'string', maxLength: 2_000, description: 'Absolute repository directory to merge into.' },
      },
      required: ['branch', 'cwd'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object', additionalProperties: true, properties: { summary: { type: 'string' }, merged: { type: 'boolean' }, stdout: { type: 'string' }, stderr: { type: 'string' } } }, render: (_args, value) => [{ type: 'text', text: value.summary }] },
    async execute(args, exec) {
      const agent = exec.agent
      assertLiveAgent(ctx, agent)
      const branch = line(args.branch)
      const cwd = String(args.cwd ?? '').trim()
      if (!branch || branch.startsWith('-') || !path.isAbsolute(cwd)) throw new Error('A valid branch and absolute repository directory are required')
      const refCheck = await runConfined(ctx, agent, ['git', 'check-ref-format', '--branch', branch], cwd, exec.signal)
      if (refCheck.exitCode !== 0) throw new Error('The branch name is not a valid Git branch')
      await askApproval(ctx, agent, `Merge branch "${branch}" into the current branch in ${cwd}.`, exec.signal)
      const result = await runConfined(ctx, agent, ['git', 'merge', '--no-ff', '--no-edit', branch], cwd, exec.signal)
      const merged = result.exitCode === 0 && !result.signal
      return {
        summary: merged
          ? `team_merge: merged ${branch}${String.fromCharCode(10)}${result.stdout}`
          : `team_merge: merge failed (exit ${result.exitCode ?? result.signal})${String.fromCharCode(10)}${result.stderr || result.stdout}`,
        merged,
        stdout: result.stdout,
        stderr: result.stderr,
        enforcement: result.enforcement,
      }
    },
  }))

  disposers.push(ctx.tools.register({
    name: 'team_memory',
    description: 'Read, add, or remove durable team or role memory in .oh-my-team/dsh-memory.json, using native DSH filesystem guards.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['read', 'add', 'remove'] },
        cwd: { type: 'string', maxLength: 2_000, description: 'Absolute initialized project directory.' },
        scope: { type: 'string', enum: ['team', 'role'] },
        role: { type: 'string', maxLength: 32, description: 'Required lowercase role id for role memory.' },
        text: { type: 'string', maxLength: 2_000 },
        entryId: { type: 'string', maxLength: 80 },
      },
      required: ['action', 'cwd'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object', additionalProperties: true, properties: { summary: { type: 'string' }, entries: { type: 'array', items: { type: 'object', additionalProperties: true } } } }, render: (_args, value) => [{ type: 'text', text: value.summary }] },
    async execute(args, exec) {
      const agent = exec.agent
      assertLiveAgent(ctx, agent)
      const scope = memoryScope(args.scope, args.role)
      const cwd = String(args.cwd ?? '').trim()
      return withMemoryLock(cwd, async () => {
        const state = await accessMemory(ctx, agent, cwd, exec.signal)
        const matches = state.data.entries.filter((entry) => entry.scope === scope.scope && (scope.scope !== 'role' || entry.role === scope.role))
        if (args.action === 'read') {
          return { summary: matches.length ? matches.map((entry) => `- ${entry.id}: ${entry.text}`).join(String.fromCharCode(10)) : 'team_memory: no entries for this scope', entries: matches }
        }
        if (args.action === 'add') {
          const text = String(args.text ?? '').replaceAll(String.fromCharCode(10), ' ').replaceAll(String.fromCharCode(13), ' ').replace(/ +/g, ' ').trim()
          if (!text || text.length > 2_000) throw new Error('Memory text must contain 1–2,000 characters')
          if (state.data.entries.length >= 100) throw new Error('Team memory supports at most 100 entries')
          const entry = { id: randomUUID(), ...scope, text, createdAt: new Date().toISOString() }
          state.data.entries.push(entry)
          await saveMemory(ctx, agent, state, exec.signal)
          return { summary: `team_memory: saved ${entry.id}`, entries: [entry] }
        }
        const index = state.data.entries.findIndex((entry) => entry.id === args.entryId && entry.scope === scope.scope && (scope.scope !== 'role' || entry.role === scope.role))
        if (index < 0) throw new Error('Memory entry not found in the requested scope')
        const [removed] = state.data.entries.splice(index, 1)
        await saveMemory(ctx, agent, state, exec.signal)
        return { summary: `team_memory: removed ${removed.id}`, entries: [] }
      })
    },
  }))

  disposers.push(ctx.tools.register({
    name: 'team_cleanup',
    description: 'Ask for one-time approval, then stop and await cleanup of all native subagents under this Team Lead.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'object', additionalProperties: true, properties: { summary: { type: 'string' } } }, render: (_args, value) => [{ type: 'text', text: value.summary }] },
    async execute(_args, exec) {
      const agent = exec.agent
      assertLiveAgent(ctx, agent)
      await askApproval(ctx, agent, 'Stop all descendant role sessions and await their native resource cleanup.', exec.signal)
      let descendants
      try { descendants = await ctx.subagents.listDescendants(agent.session.id, exec.signal) } catch { descendants = undefined }
      await ctx.subagents.drainDescendants([agent])
      const descendantIds = new Set((descendants ?? []).map((entry) => String(entry.id)))
      let released = 0
      for (const task of listTasks(ctx, agent)) {
        if (task.status !== 'in_progress' || !descendantIds.has(String(task.ownerId))) continue
        await ctx.agentTeams.updateTask(agent, {
          taskId: task.id,
          expectedRevision: task.revision,
          action: 'reassign',
        }, exec.signal)
        released += 1
      }
      const releaseStatus = descendants === undefined ? 'child ownership could not be enumerated' : `released ${released} incomplete task(s)`
      return { summary: `team_cleanup: stopped descendant role sessions and ${releaseStatus}; native worktrees remain managed by DSH until session archive.` }
    },
  }))

  disposers.push(ctx.tools.register({
    name: 'team_question',
    description: 'Ask the user a structured native DSH question and wait for the response before continuing.',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', maxLength: 500 },
        options: { type: 'array', minItems: 2, maxItems: 10, items: { type: 'string', maxLength: 100 } },
        detail: { type: 'string', maxLength: 2_000 },
      },
      required: ['question', 'options'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object', additionalProperties: true, properties: { summary: { type: 'string' }, answer: { type: 'string' } } }, render: (_args, value) => [{ type: 'text', text: value.summary }] },
    async execute(args, exec) {
      const agent = exec.agent
      assertLiveAgent(ctx, agent)
      const questions = ctx.get('userQuestions')
      if (!questions) throw new Error('Native user-questions service is unavailable')
      const answer = await questions.ask({
        agent,
        signal: exec.signal,
        questions: [{ id: 'answer', question: bounded(args.question, 500), detail: bounded(args.detail ?? '', 2_000), options: args.options.map((label) => ({ label: line(label) })) }],
      })
      const item = answer.answers?.find((entry) => entry.id === 'answer')
      const selected = item?.selected ?? []
      const value = item?.custom ?? selected.join(', ')
      return { summary: `team_question: ${value || '(skipped)'}`, answer: value }
    },
  }))

  disposers.push(ctx.tools.register({
    name: 'team_permission',
    description: 'Require user confirmation for future native tool approvals on the live Team Lead.',
    parameters: { type: 'object', properties: { policy: { type: 'string', enum: ['ask'] } }, required: ['policy'], additionalProperties: false },
    output: { schema: { type: 'object', additionalProperties: true, properties: { summary: { type: 'string' } } }, render: (_args, value) => [{ type: 'text', text: value.summary }] },
    execute(args, exec) {
      const agent = exec.agent
      assertLiveAgent(ctx, agent)
      if (args.policy !== 'ask') throw new Error('Agents may require user confirmation but cannot disable approval prompts')
      const approval = ctx.get('approval')
      if (!approval || typeof approval.setPolicy !== 'function') throw new Error('Native approval service is unavailable')
      approval.setPolicy(agent, 'ask')
      return { summary: 'team_permission: native approval prompts are required' }
    },
  }))

  return disposers
}
