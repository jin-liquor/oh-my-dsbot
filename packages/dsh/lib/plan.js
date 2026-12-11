/**
 * Workstream and plan shapes used by the retained self-built tools.
 *
 * A workstream is projected from a native Agent Teams task, so this module only
 * describes the mapping and its validation; it stores nothing.
 * @module oh-my-team-dsh/plan
 */

import {
  CORE_STATUSES,
  MAX_ITEMS,
  MAX_PLAN_ACCEPTANCE,
  MAX_PLAN_WORKSTREAMS,
  MAX_TEXT,
  RESERVED_ROLES,
  bounded,
  line,
} from './constants.js'

/**
 * Map a native Team task status onto the core status vocabulary.
 *
 * DSH has four states; the project-local vocabulary has five. `review` is not
 * produced by DSH — it is reached only after the retained `team_verify` tool
 * runs acceptance commands, so a completed DSH task maps to `done`.
 * @param task - a native `TeamTaskView`.
 * @returns the core status shown to the model.
 */
export function taskStatus(task) {
  if (task.status === 'completed') return 'done'
  if (task.status === 'in_progress') return 'running'
  if (task.status === 'deleted') return 'blocked'
  return task.ready ? 'planned' : 'blocked'
}

/**
 * Recover the role a task was planned for.
 *
 * A native task is unowned until a teammate claims it, so the owning agent name
 * is not yet available. `team_plan` writes `role: title` as the subject, which
 * keeps the role readable on the board and recoverable here; once the task is
 * claimed the live owner name wins.
 * @param task - a native `TeamTaskView`.
 * @returns the role label and the display title.
 */
export function roleAndTitle(task) {
  const subject = String(task.subject ?? '')
  const separator = subject.indexOf(': ')
  if (separator > 0) {
    return {
      role: line(subject.slice(0, separator)),
      title: line(subject.slice(separator + 2)),
    }
  }
  const owner = line(task.ownerName ?? task.ownerId ?? '')
  if (owner) return { role: owner, title: line(subject) }
  return { role: 'unassigned', title: line(subject) }
}

function parseCriteria(description, label) {
  const marker = `\n\n${label}:\n`
  const start = description.indexOf(marker)
  if (start < 0) return []
  const contentStart = start + marker.length
  const next = ['Acceptance criteria', 'Plan acceptance criteria']
    .filter((candidate) => candidate !== label)
    .map((candidate) => description.indexOf(`\n\n${candidate}:\n`, contentStart))
    .filter((index) => index >= 0)
  const contentEnd = next.length > 0 ? Math.min(...next) : description.length
  return description.slice(contentStart, contentEnd)
    .split('\n')
    .map((entry) => entry.replace(/^\s*-\s*/, '').trim())
    .filter(Boolean)
}

function criteriaStorageLength(label, entries) {
  return entries.length === 0
    ? 0
    : label.length + 3 + entries.reduce((total, entry) => total + String(entry ?? '').length + 3, 0)
}

/**
 * Project one native task onto a workstream record.
 * @param task - a native `TeamTaskView`.
 * @returns the workstream projection.
 */
export function projectWorkstream(task) {
  const { role, title } = roleAndTitle(task)
  const description = String(task.description ?? '')
  const markers = ['\n\nAcceptance criteria:\n', '\n\nPlan acceptance criteria:\n']
  const bodyEnd = markers.map((marker) => description.indexOf(marker)).filter((index) => index >= 0)
  const deliverable = bodyEnd.length > 0 ? description.slice(0, Math.min(...bodyEnd)) : description
  const acceptance = parseCriteria(description, 'Acceptance criteria')
  const planAcceptance = parseCriteria(description, 'Plan acceptance criteria')
  return {
    role,
    title,
    deliverable: bounded(deliverable),
    files: (task.writeScopes ?? []).map((scope) => line(scope)),
    acceptance,
    planAcceptance,
    dependencies: (task.blockedBy ?? []).map((id) => line(id)),
    status: taskStatus(task),
    taskId: String(task.id),
    revision: task.revision,
    writeScopes: (task.writeScopes ?? []).map((scope) => line(scope)),
  }
}

/**
 * Project the whole board onto a plan-shaped document.
 * @param tasks - native task views in creation order.
 * @param goal - the goal statement to show.
 * @returns the plan projection.
 */
export function projectPlan(tasks, goal) {
  return {
    goal: bounded(goal ?? 'DSH Agent Teams task board'),
    acceptance: ['Every workstream is represented by a native Agent Teams task'],
    workstreams: tasks.map(projectWorkstream),
  }
}

/**
 * Validate a model-supplied plan before it reaches the native board.
 *
 * The checks mirror `@oh-my-team/core` `validatePlan` for the fields DSH can
 * express; they exist so a bad plan fails before any task is created.
 * @param input - the raw tool argument.
 * @returns the list of human-readable errors; empty means valid.
 */
export function validatePlan(input) {
  const errors = []
  if (!input || typeof input !== 'object') return ['plan must be an object']

  if (typeof input.goal !== 'string' || input.goal.trim() === '') {
    errors.push('goal is required')
  }
  if (!Array.isArray(input.acceptance) || input.acceptance.length === 0) {
    errors.push('acceptance must be a non-empty array')
  } else {
    if (input.acceptance.length > MAX_PLAN_ACCEPTANCE) {
      errors.push(`acceptance supports at most ${MAX_PLAN_ACCEPTANCE} items`)
    }
    if (input.acceptance.some((item) => typeof item !== 'string' || item.trim() === '' || item.length > 500)) {
      errors.push('acceptance entries must be non-empty strings up to 500 characters')
    }
  }

  if (!Array.isArray(input.workstreams) || input.workstreams.length === 0) {
    errors.push('workstreams must be a non-empty array')
    return errors
  }
  if (input.workstreams.length > MAX_PLAN_WORKSTREAMS) {
    errors.push(`workstreams supports at most ${MAX_PLAN_WORKSTREAMS} items`)
    return errors
  }

  const roles = new Set()
  const earlierRoles = new Set()
  for (const [index, stream] of input.workstreams.entries()) {
    if (!stream || typeof stream !== 'object') {
      errors.push(`workstreams[${index}] must be an object`)
      continue
    }
    if (typeof stream.role !== 'string' || stream.role.trim() === '') {
      errors.push(`workstreams[${index}].role is required`)
    } else if (RESERVED_ROLES.has(stream.role)) {
      errors.push(`workstreams[${index}].role is reserved: ${stream.role}`)
    } else if (roles.has(stream.role)) {
      errors.push(`duplicate workstream role: ${stream.role}`)
    } else {
      roles.add(stream.role)
    }
    if (typeof stream.title !== 'string' || stream.title.trim() === '') {
      errors.push(`workstreams[${index}].title is required`)
    } else if (stream.title.length > 500) {
      errors.push(`workstreams[${index}].title must be at most 500 characters`)
    }
    if (typeof stream.deliverable !== 'string' || stream.deliverable.trim() === '') {
      errors.push(`workstreams[${index}].deliverable is required`)
    } else if (stream.deliverable.length > 4_000) {
      errors.push(`workstreams[${index}].deliverable must be at most 4000 characters`)
    }
    if (!Array.isArray(stream.acceptance) || stream.acceptance.length === 0) {
      errors.push(`workstreams[${index}].acceptance must be non-empty`)
    } else {
      if (stream.acceptance.length > MAX_PLAN_ACCEPTANCE) {
        errors.push(`workstreams[${index}].acceptance supports at most ${MAX_PLAN_ACCEPTANCE} items`)
      }
      if (stream.acceptance.some((item) => typeof item !== 'string' || item.trim() === '' || item.length > 500)) {
        errors.push(`workstreams[${index}].acceptance entries must be non-empty strings up to 500 characters`)
      }
    }
    const persistedChars = String(stream.deliverable ?? '').length +
      criteriaStorageLength('Acceptance criteria', Array.isArray(stream.acceptance) ? stream.acceptance : []) +
      criteriaStorageLength('Plan acceptance criteria', Array.isArray(input.acceptance) ? input.acceptance : [])
    if (persistedChars > MAX_TEXT) {
      errors.push(`workstreams[${index}] plus plan acceptance exceeds the ${MAX_TEXT}-character native task limit`)
    }
    if (Array.isArray(stream.files) && stream.files.length > MAX_ITEMS) {
      errors.push(`workstreams[${index}].files supports at most ${MAX_ITEMS} items`)
    }
    if (Array.isArray(stream.dependencies)) {
      if (stream.dependencies.length > MAX_PLAN_WORKSTREAMS) {
        errors.push(`workstreams[${index}].dependencies supports at most ${MAX_PLAN_WORKSTREAMS} items`)
      }
      for (const dependency of stream.dependencies) {
        if (dependency === stream.role) errors.push(`workstreams[${index}] cannot depend on itself`)
        else if (!earlierRoles.has(dependency)) {
          errors.push(`workstreams[${index}] dependency ${dependency} must name an earlier role`)
        }
      }
    }
    if (typeof stream.role === 'string' && stream.role.trim()) earlierRoles.add(stream.role)
  }
  return errors
}

/** Exposed for the status projection so callers do not re-import the vocabulary. */
export { CORE_STATUSES }
