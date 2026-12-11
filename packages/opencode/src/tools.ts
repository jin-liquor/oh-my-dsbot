import { resolve } from "node:path";
import type { Ctx } from "./state-sync.js";
import { deliveryTools } from "./tools/delivery.js";
import { interactionTools } from "./tools/interaction.js";
import { observationTools } from "./tools/observation.js";
import { orchestrationTools } from "./tools/orchestration.js";
import { planningTools } from "./tools/planning.js";
// Re-exported for tests and other modules that import the shared helpers here.
export {
  MANAGEMENT_TOOLS,
  requireChief,
  withChief,
  type ManagementTool,
  type ToolRunContext,
  type ToolResult,
  type ToolSpec,
  type TeamToolkit,
} from "./tools/shared.js";
import type { ToolEditorLike, ToolSpec, TeamToolkit } from "./tools/shared.js";

/**
 * Register the `team` namespace tools.
 *
 * The tool groups are separated by responsibility so a change in one area
 * cannot disturb the others:
 * - `planning`      plan, status, report, publish, agents, migrate, doctor
 * - `orchestration` spawn, send, mark
 * - `delivery`      verify, merge, cleanup
 * - `interaction`   permission, form
 * - `observation`   wait, collect
 *
 * Authorization, path containment, and state publishing live in `tools/shared.ts`
 * so every group applies the same rules.
 */
export async function registerTools(ctx: Ctx, chiefAgentID = "chief"): Promise<void> {
  const toolkit: TeamToolkit = {
    ctx,
    chiefAgentID,
    root: resolve(ctx.location.project.canonical),
    projectID: ctx.location.project.id,
  };

  await ctx.tool.transform((rawEditor) => {
    const editor = rawEditor as unknown as ToolEditorLike;
    editor.namespace({
      name: "team",
      description: "oh-my-team project-local team orchestration",
    });

    const tools: ToolSpec[] = [
      ...planningTools(toolkit),
      ...orchestrationTools(toolkit),
      ...deliveryTools(toolkit),
      ...interactionTools(toolkit),
      ...observationTools(toolkit),
    ];
    for (const tool of tools) editor.add(tool);
  });
}