/**
 * Prompt and notification surface for the oh-my-team DSH adapter.
 *
 * The state the model sees is rebuilt from the native board on every access, so
 * this module holds no cache: it only renders.
 * @module oh-my-team-dsh/prompt
 */

import { bounded } from './constants.js'
import { listTasks, projectStatusRows } from './native.js'

/**
 * Render the team-state section injected into the system prompt.
 *
 * DSH assembles prompt sections per model step, so this returns plain text; the
 * caller re-registers on the board change feed rather than caching a string.
 * @param ctx - plugin context.
 * @param agent - exact calling agent.
 * @returns the section body, or an empty string when there is nothing to report.
 */
export function renderStateSection(ctx, agent) {
  const rows = projectStatusRows(listTasks(ctx, agent))
  if (rows.length === 0) return ''
  const lines = [
    '## Team board',
    'The native Agent Teams board is the source of truth. Read it with `team_status`.',
    '',
    '| id | status | subject | owner | ready |',
    '|---|---|---|---|---|',
  ]
  for (const row of rows) {
    lines.push(
      `| ${row.id} | ${row.status} | ${bounded(row.subject, 120).replaceAll('|', '\\|')} | ${
        row.owner ?? '-'
      } | ${row.ready ? 'yes' : 'no'} |`,
    )
  }
  return lines.join('\n')
}

/**
 * Build the short wake text for a batch of finished tasks.
 *
 * Only the changed tasks are named: the full table is already in the prompt.
 * @param rows - status rows for the tasks that changed.
 * @returns the notification body.
 */
export function renderWakeText(rows) {
  const entries = rows.map(
    (row) => `- ${row.id} ${row.subject}: ${row.status}${row.owner ? ` @${row.owner}` : ''}`,
  )
  return [
    '[oh-my-team] Team board update:',
    ...entries,
    'Use team_status to inspect the board before continuing.',
  ].join('\n')
}
