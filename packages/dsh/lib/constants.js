/**
 * Shared limits and vocabulary for the oh-my-team DSH adapter.
 *
 * Everything the model can influence is bounded here so no single tool call can
 * inflate the session log or the prompt.
 * @module oh-my-team-dsh/constants
 */

/** Maximum characters kept from any model-supplied single-line text field. */
export const MAX_LINE = 500;

/** Maximum characters kept from a model-supplied paragraph or blocker. */
export const MAX_TEXT = 4_000;

/** Maximum entries kept from a model-supplied list. */
export const MAX_ITEMS = 50;

/** Upper bounds for a saved plan. */
export const MAX_PLAN_WORKSTREAMS = 50;
export const MAX_PLAN_ACCEPTANCE = 20;

/** Core team status vocabulary. DSH task statuses map onto a subset of it. */
export const CORE_STATUSES = ['planned', 'running', 'blocked', 'review', 'done'];

/** Roles the DSH adapter refuses to hand to a worker. */
export const RESERVED_ROLES = new Set(['chief', 'build', 'plan', 'general', 'explore']);

/** Prefix for project directories owned by this adapter. */
export const TEAM_DIR = '.oh-my-team';

/**
 * Cut a string to at most `limit` characters, marking the truncation.
 *
 * The marker is charged against the limit, so the result never exceeds the
 * caller's budget: a bound that a marker can break is not a bound.
 * @param value - any value; non-strings stringify.
 * @param limit - maximum result length, marker included.
 * @returns the bounded string.
 */
export function bounded(value, limit = MAX_TEXT) {
  const text = String(value ?? '');
  if (text.length <= limit) return text;
  const marker = `…[truncated ${text.length - limit}]`;
  return `${text.slice(0, Math.max(0, limit - marker.length))}${marker}`;
}

/**
 * Keep one line of model-supplied text.
 * @param value - any value.
 * @returns a single-line string capped at {@link MAX_LINE}.
 */
export function line(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return bounded(text, MAX_LINE);
}
