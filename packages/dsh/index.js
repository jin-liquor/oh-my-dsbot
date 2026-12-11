/**
 * Host half of the oh-my-team DSH bundle.
 *
 * Design rules this file follows, and why:
 * - The session log is the only source of truth. Nothing here writes
 *   `.oh-my-team/state.json`, and no custom session event type is appended:
 *   readers accept an unknown stored event only when its envelope carries
 *   `ignorable: true`, which `Session.append()` cannot set.
 * - Native services do the work. Tasks come from `ctx.agentTeams`, goals from
 *   `ctx.goals`, checkouts from `ctx.worktrees`, and ambient state from the
 *   session log. This bundle adds only the capabilities DSH does not have.
 * - Every registration is an effect. `apply` returns the promise of a disposer
 *   list so unloading the bundle — including an HMR replacement — removes the
 *   tools and the prompt section.
 * @module @oh-my-team/dsh
 */

import { renderStateSection } from './lib/prompt.js'
import { registerTools } from './lib/tools.js'
import { registerWorkflowTools } from './lib/workflows.js'

/** Services this bundle needs; a profile without them leaves it inactive. */
export const inject = ['tools', 'systemPrompt', 'agentTeams', 'goals', 'worktrees', 'subagents', 'fs']

/**
 * No `Config` schema is exported on purpose.
 *
 * Cordis validates a plugin's `Config` through the Standard Schema interface
 * (`Config['~standard'].validate`), so a plain object literal throws at
 * activation. The two fields below are therefore read and coerced in
 * {@link resolveConfig}, which keeps an invalid value from breaking activation.
 */

/** Bundle display configuration, editable from `cordis.patch.yml`. */
const DEFAULTS = {
  /** Inject the compact board table into the system prompt. */
  promptSection: true,
  /** Text used when no goal is set, so the plan projection is never blank. */
  defaultGoal: '',
}

/** Fully resolved configuration with every default applied. */
function resolveConfig(config) {
  const merged = config && typeof config === 'object' ? config : {}
  return {
    promptSection: merged.promptSection !== false,
    defaultGoal: typeof merged.defaultGoal === 'string' ? merged.defaultGoal : DEFAULTS.defaultGoal,
  }
}

/**
 * Activate the bundle.
 *
 * Tool registration is scoped to the calling context, so the model sees these
 * tools wherever the plugin is mounted and loses them when it unloads.
 * @param ctx - plugin context.
 * @param config - raw configuration from the loader row.
 * @returns a disposer that releases every registration.
 */
export function apply(ctx, config) {
  const resolved = resolveConfig(config)
  const disposers = []

  disposers.push(...registerTools(ctx, resolved))
  disposers.push(...registerWorkflowTools(ctx))

  if (resolved.promptSection) {
    disposers.push(ctx.systemPrompt.section({
      name: 'oh-my-team:board',
      // Just after the tool guidance, before user-provided context.
      order: ctx.systemPrompt.getSectionOrder('TOOL_GOAL') + 1,
      text: (context) => {
        const agent = context?.agent
        if (!agent) return ''
        try {
          return renderStateSection(ctx, agent)
        } catch {
          // A prompt section must never break a model step; an unavailable
          // board simply contributes nothing and the tool still reports why.
          return ''
        }
      },
    }))
  }

  return () => {
    for (const dispose of disposers.reverse()) dispose?.()
  }
}

export default { apply, inject }
