import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  assertProjectLocal,
  DEFAULT_ROLE_TEMPLATES,
  migrateLegacyState,
  readPlan,
  readTeamState,
  renderSessionState,
  sessionStateFile,
  writePlan,
  type TeamPlan,
} from "@oh-my-team/core";
import { ensureRoleAgent, MANAGED_AGENT_PREFIX } from "../agents.js";
import { currentBranch, git, isClean } from "../git.js";
import { ensureProjectInfo, projectRoleAgent } from "../project-store.js";
import { rolePromptFile } from "../prompts.js";
import { STATE_KEY } from "../state-sync.js";
import {
  emptySchema,
  migrateSchema,
  planSchema,
  reportSchema,
  statusSchema,
} from "./schemas.js";
import {
  ensureProjectSession,
  liveStatus,
  sync,
  text,
  withChief,
  type TeamToolkit,
  type ToolSpec,
} from "./shared.js";

/** Plan, status, reporting, publishing, and project diagnostics. */
export function planningTools(toolkit: TeamToolkit): ToolSpec[] {
  const { ctx, chiefAgentID, root, projectID } = toolkit;

  const plan: ToolSpec = {
    name: "plan",
    description:
      "Validate an oh-my-team plan before spawning sessions. Checks goal, acceptance, workstreams, agent mappings, boundaries and duplicate roles.",
    input: planSchema,
    options: { codemode: true },
    execute: withChief("plan", chiefAgentID, async (input, context) => {
      void context;
      const { validatePlan } = await import("@oh-my-team/core");
      const bounds = input as { acceptance?: unknown; workstreams?: unknown };
      if (Array.isArray(bounds.acceptance) && bounds.acceptance.length > 20) {
        throw new Error("acceptance supports at most 20 items");
      }
      if (Array.isArray(bounds.workstreams) && bounds.workstreams.length > 50) {
        throw new Error("workstreams supports at most 50 items");
      }
      const errors = validatePlan(input);
      if (errors.length > 0) {
        return {
          content: `plan: ${errors.length} error(s)\n- ${errors.join("\n- ")}`,
          metadata: { errors },
        };
      }
      const value = input as {
        base?: string;
        goal: string;
        acceptance: string[];
        workstreams: Array<Record<string, unknown>>;
      } & Record<string, unknown>;
      const base = value.base ?? (await currentBranch(root));
      const { base: _base, ...planValue } = value;
      await writePlan(root, planValue as unknown as TeamPlan, base);
      return {
        content: `plan: ok\nbase=${base}\nworkstreams=${value.workstreams.length}\nplan=${root}/.oh-my-team/plan.json`,
        metadata: { base, workstreams: value.workstreams.length },
      };
    }),
  };

  const status: ToolSpec = {
    name: "status",
    description:
      "Read project team state and live session status, then inject the current state into this session.",
    input: statusSchema,
    options: { codemode: true },
    execute: async (input, context) => {
      const state = await readTeamState(root);
      const role = text((input as { role?: unknown }).role);
      const selected = role
        ? state.sessions.filter((session) => session.role === role)
        : state.sessions;
      const lines: string[] = [];
      for (const session of selected) {
        if (!session.sessionID) {
          lines.push(`${session.role}: no sessionID`);
          continue;
        }
        try {
          await ensureProjectSession(ctx, session.sessionID, root, projectID);
          const live = await liveStatus(ctx, session);
          lines.push(
            `${session.role}: agent=${session.agent ?? "-"} state=${session.status} running=${live.running} final=${live.final} blocked=${live.blocked} stale=${live.stale} outcome=${live.outcome ?? "-"}`,
          );
        } catch (error) {
          lines.push(`${session.role}: session error: ${String(error)}`);
        }
      }
      const markdown = renderSessionState(state);
      await ctx.session.instructions.entry.put({
        sessionID: context.sessionID,
        key: STATE_KEY,
        value: markdown,
      });
      return { content: `${lines.join("\n")}\n\n${markdown}` };
    },
  };

  const report: ToolSpec = {
    name: "report",
    description:
      "Build a final markdown report from state, live status, branch commits, diffstat, and blockers.",
    input: reportSchema,
    options: { codemode: true },
    execute: async (input) => {
      const state = await readTeamState(root);
      const value = input as { roles?: string[] };
      const selected =
        value.roles && value.roles.length > 0
          ? state.sessions.filter((session) => value.roles!.includes(session.role))
          : state.sessions;
      const planValue = await readPlan(root);
      const lines = [
        "# Team Report",
        "",
        `Project: \`${state.projectRoot}\``,
        `Base: ${state.base}`,
        `Updated: ${state.updatedAt}`,
      ];
      if (planValue) {
        lines.push("", `Goal: ${planValue.plan.goal}`, "", "Acceptance:");
        for (const item of planValue.plan.acceptance) lines.push(`- ${item}`);
      }
      lines.push("", "| role | status | agent | live | commits | blocker |", "|---|---|---|---|---|---|");
      const details: string[] = [];
      for (const session of selected) {
        let live = "-";
        try {
          if (session.sessionID) {
            await ensureProjectSession(ctx, session.sessionID, root, projectID);
          }
          const liveState = await liveStatus(ctx, session);
          live = liveState.blocked
            ? "blocked"
            : liveState.final
              ? `final:${liveState.outcome ?? "-"}`
              : liveState.running
                ? "running"
                : "waiting";
        } catch (error) {
          live = `error:${String(error).slice(0, 80)}`;
        }
        let commits = "-";
        let diffstat = "";
        try {
          const log = await git(root, ["log", "--oneline", `${state.base}..${session.branch}`]);
          commits = log ? `${log.split("\n").length}` : "0";
          diffstat = await git(root, ["diff", "--stat", `${state.base}..${session.branch}`]);
        } catch {
          commits = "?";
        }
        lines.push(
          `| ${session.role} | ${session.status} | ${session.agent ?? "-"} | ${live} | ${commits} | ${session.blocker.replaceAll("|", "\\|") || "-"} |`,
        );
        details.push(
          `## ${session.role}\nstatus=${session.status} live=${live} branch=${session.branch}\n\n${
            diffstat ? `\`\`\`\n${diffstat}\n\`\`\`` : "(no diffstat)"
          }`,
        );
      }
      return { content: `${lines.join("\n")}\n\n${details.join("\n\n")}` };
    },
  };

  const publish: ToolSpec = {
    name: "publish",
    description: "Write .oh-my-team/SESSION_STATE.md and inject it into this session.",
    input: emptySchema,
    options: { codemode: true },
    execute: withChief("publish", chiefAgentID, async (_input, context) => {
      const markdown = await sync(toolkit, false, context.sessionID);
      return { content: `published: ${sessionStateFile(root)}\n\n${markdown}` };
    }),
  };

  const agents: ToolSpec = {
    name: "agents",
    description:
      "List built-in role agent templates, project prompts, and current role assignments.",
    input: emptySchema,
    options: { codemode: true },
    execute: async () => {
      const project = await ensureProjectInfo(root);
      let sessions: Awaited<ReturnType<typeof readTeamState>>["sessions"];
      try {
        sessions = (await readTeamState(root)).sessions;
      } catch {
        sessions = [];
      }
      const lines = ["| role | agent | prompt | status |", "|---|---|---|---|"];
      for (const template of DEFAULT_ROLE_TEMPLATES) {
        const session = sessions.find((item) => item.role === template.role);
        const agentID = session?.agent ?? projectRoleAgent(project, root, template.role);
        lines.push(
          `| ${template.role} | ${agentID} | ${existsSync(rolePromptFile(root, template.role)) ? "yes" : "no"} | ${session?.status ?? "-"} |`,
        );
      }
      return { content: lines.join("\n") };
    },
  };

  const migrate: ToolSpec = {
    name: "migrate",
    description:
      "Import a legacy .opencode-team.json state into .oh-my-team/state.json without deleting the old file.",
    input: migrateSchema,
    options: { codemode: true },
    execute: withChief("migrate", chiefAgentID, async (input, context) => {
      const value = input as { source?: string; force?: boolean };
      const candidates = [
        join(root, ".opencode-team.json"),
        join(root, ".opencode-team", "state.json"),
      ];
      const source = value.source
        ? resolve(root, value.source)
        : candidates.find((path) => existsSync(path));
      if (!source) throw new Error("legacy state not found");
      assertProjectLocal(root, source);
      const target = join(root, ".oh-my-team", "state.json");
      if (existsSync(target) && !value.force) {
        throw new Error(`${target} already exists; use force to replace it`);
      }
      const raw = JSON.parse(readFileSync(source, "utf8")) as unknown;
      const state = migrateLegacyState(root, raw);
      for (const session of state.sessions) {
        const ensured = await ensureRoleAgent(ctx, root, {
          role: session.role,
          title: session.title,
          ...(session.agent ? { agent: session.agent } : {}),
        });
        session.agent = ensured.agentID;
        session.agentManaged = ensured.managed;
      }
      const markdown = await sync(
        toolkit,
        (latest) => {
          latest.base = state.base;
          latest.projectRoot = state.projectRoot;
          latest.sessions = state.sessions;
          if (state.decisions) latest.decisions = state.decisions;
          return true;
        },
        context.sessionID,
      );
      return {
        content: `migrate: ok\nsource=${source}\nsessions=${state.sessions.length}\nold state retained\n\n${markdown}`,
        metadata: { source, sessions: state.sessions.length },
      };
    }),
  };

  const doctor: ToolSpec = {
    name: "doctor",
    description:
      "Check project scope, state, worktrees, and session project IDs before spawning.",
    input: emptySchema,
    options: { codemode: true },
    execute: async () => {
      const issues: string[] = [];
      let state: Awaited<ReturnType<typeof readTeamState>>;
      try {
        state = await readTeamState(root);
      } catch {
        return { content: `doctor: no state at ${root}/.oh-my-team/state.json` };
      }
      if (resolve(state.projectRoot) !== root) {
        issues.push(`state projectRoot ${state.projectRoot} != ${root}`);
      }
      for (const legacy of [".opencode-team.json", ".opencode-team"]) {
        if (existsSync(join(root, legacy))) {
          issues.push(`legacy team state found: ${legacy}; migrate it to .oh-my-team/`);
        }
      }
      for (const session of state.sessions) {
        const directory = join(root, ".oh-my-team", "worktrees", session.role);
        if (resolve(session.directory) !== root) {
          if (!existsSync(directory)) {
            issues.push(`${session.role}: worktree missing: ${directory}`);
          } else {
            try {
              if (!(await isClean(directory))) {
                issues.push(`${session.role}: worktree dirty: ${directory}`);
              }
              const branch = await currentBranch(directory);
              if (branch !== session.branch) {
                issues.push(`${session.role}: branch ${branch} != ${session.branch}`);
              }
            } catch (error) {
              issues.push(`${session.role}: worktree check failed: ${String(error)}`);
            }
          }
        }
        if (!session.agent) {
          issues.push(`${session.role}: no agent`);
        } else {
          try {
            const agent = (await ctx.agent.get({ agentID: session.agent })).data;
            if (agent.mode !== "primary" && agent.mode !== "all") {
              issues.push(`${session.role}: agent ${session.agent} mode=${agent.mode}`);
            }
            if (
              agent.description?.startsWith(MANAGED_AGENT_PREFIX) &&
              !existsSync(rolePromptFile(root, session.role))
            ) {
              issues.push(
                `${session.role}: prompt missing: ${rolePromptFile(root, session.role)}`,
              );
            }
          } catch (error) {
            issues.push(`${session.role}: agent ${session.agent} check failed: ${String(error)}`);
          }
        }
        if (!session.sessionID) {
          issues.push(`${session.role}: no sessionID`);
          continue;
        }
        try {
          const info = await ensureProjectSession(ctx, session.sessionID, root, projectID);
          assertProjectLocal(root, info.location.directory);
        } catch (error) {
          issues.push(`${session.role}: session check failed: ${String(error)}`);
        }
      }
      return {
        content:
          issues.length === 0
            ? `doctor: ok\nproject=${projectID}\nstate=${root}/.oh-my-team/state.json`
            : `doctor: ${issues.length} issue(s)\n- ${issues.join("\n- ")}`,
      };
    },
  };

  return [plan, status, report, publish, agents, migrate, doctor];
}