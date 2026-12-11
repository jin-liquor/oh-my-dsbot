import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import {
  findSession,
  MARK_LIMITS,
  nowIso,
  readTeamState,
  type TeamStatus,
} from "@oh-my-team/core";
import {
  commitsAhead,
  currentBranch,
  deleteBranch,
  isClean,
  mergeNoFf,
  removeWorktree,
  runCommand,
} from "../git.js";
import { cleanupSchema, mergeSchema, verifySchema } from "./schemas.js";
import {
  assertSafeWorktreePath,
  ensureProjectSession,
  sync,
  withChief,
  type TeamToolkit,
  type ToolSpec,
} from "./shared.js";

/** Acceptance runs, branch merging, and worktree cleanup. */
export function deliveryTools(toolkit: TeamToolkit): ToolSpec[] {
  const { ctx, chiefAgentID, root, projectID } = toolkit;

  const verify: ToolSpec = {
    name: "verify",
    description:
      "Run acceptance commands in each role worktree and mark it review or blocked.",
    input: verifySchema,
    options: { codemode: true },
    execute: withChief("verify", chiefAgentID, async (input, context) => {
      const value = input as { roles?: string[]; commands: string[]; timeoutMs?: number };
      if (!Array.isArray(value.commands) || value.commands.length === 0) {
        throw new Error("commands must be a non-empty array");
      }
      if (value.commands.length > 50) {
        throw new Error("verify supports at most 50 commands");
      }
      const state = await readTeamState(root);
      const selected =
        value.roles && value.roles.length > 0
          ? state.sessions.filter((session) => value.roles!.includes(session.role))
          : state.sessions;
      if (selected.length === 0) throw new Error("no team sessions to verify");
      const timeoutMs = Math.min(Math.max(value.timeoutMs ?? 300_000, 1_000), 1_800_000);
      const notes: string[] = [];
      const issues: string[] = [];
      const patches: Array<{ role: string; status: TeamStatus; blocker: string }> = [];
      for (const session of selected) {
        if (!existsSync(session.directory)) {
          const blocker = `verify: directory missing ${session.directory}`;
          patches.push({ role: session.role, status: "blocked", blocker });
          issues.push(`${session.role}: ${blocker}`);
          continue;
        }
        const failures: string[] = [];
        for (const command of value.commands) {
          const result = await runCommand(session.directory, command, timeoutMs);
          if (!result.ok) {
            failures.push(
              `${command} (timedOut=${result.timedOut}): ${result.stderr.slice(0, 1_000)}`,
            );
          }
        }
        if (failures.length === 0) {
          patches.push({ role: session.role, status: "review", blocker: "" });
          notes.push(`${session.role}: verify ok (${value.commands.length} command(s))`);
        } else {
          patches.push({
            role: session.role,
            status: "blocked",
            blocker: `verify failed: ${failures[0]}`,
          });
          issues.push(`${session.role}: ${failures.join("; ")}`);
        }
      }
      const markdown = await sync(
        toolkit,
        (latest) => {
          for (const patch of patches) {
            const entry = findSession(latest, patch.role);
            if (!entry) continue;
            entry.status = patch.status;
            entry.blocker = patch.blocker;
            entry.updatedAt = nowIso();
          }
          return patches.length > 0;
        },
        context.sessionID,
      );
      return {
        content: `verify:${issues.length === 0 ? " ok" : " issues"}\n${notes.join("\n")}${
          issues.length > 0 ? `\nissues:\n${issues.join("\n")}` : ""
        }\n\n${markdown}`,
        metadata: { notes, issues },
      };
    }),
  };

  const merge: ToolSpec = {
    name: "merge",
    description:
      "Merge role branches into the current base in order, after checking worktree cleanliness and commits.",
    input: mergeSchema,
    options: { codemode: true },
    execute: withChief("merge", chiefAgentID, async (input, context) => {
      const state = await readTeamState(root);
      const value = input as {
        order?: string[];
        testCommand?: string;
        testTimeoutMs?: number;
      };
      const roles =
        value.order && value.order.length > 0
          ? value.order
          : state.sessions.map((session) => session.role);
      if (roles.length === 0) throw new Error("no roles to merge");
      const checkedOut = await currentBranch(root);
      if (checkedOut !== state.base) {
        throw new Error(
          `project root is on branch ${checkedOut}, expected base ${state.base}; ` +
            `switch back with \`git switch ${state.base}\` before team_merge`,
        );
      }
      await ctx.permission.assert({
        sessionID: context.sessionID,
        agent: context.agent,
        action: "team.merge",
        resources: roles,
      });
      if (!(await isClean(root))) {
        throw new Error(`project root is dirty: ${root}`);
      }

      const notes: string[] = [];
      const issues: string[] = [];
      const merged: string[] = [];
      const patches = new Map<string, { status: TeamStatus; blocker: string }>();

      for (const role of roles) {
        const session = findSession(state, role);
        if (!session) {
          issues.push(`${role}: no team session`);
          continue;
        }
        if (!existsSync(session.directory)) {
          issues.push(`${role}: worktree missing: ${session.directory}`);
          continue;
        }
        if (!(await isClean(session.directory))) {
          issues.push(`${role}: worktree dirty`);
          continue;
        }
        const branch = await currentBranch(session.directory);
        if (branch !== session.branch) {
          issues.push(`${role}: branch ${branch} != ${session.branch}`);
          continue;
        }
        const ahead = await commitsAhead(session.directory, state.base);
        if (ahead === 0) {
          patches.set(role, { status: "done", blocker: "" });
          notes.push(`${role}: no commits ahead of ${state.base}`);
          continue;
        }
        try {
          await mergeNoFf(root, branch, `merge ${role} (${branch})`);
          patches.set(role, { status: "review", blocker: "" });
          merged.push(role);
          notes.push(`${role}: merged ${branch} (${ahead} commit(s))`);
        } catch (error) {
          patches.set(role, { status: "blocked", blocker: String(error) });
          issues.push(`${role}: ${String(error)}`);
          break;
        }
      }

      if (issues.length === 0 && value.testCommand) {
        const result = await runCommand(
          root,
          value.testCommand,
          Math.min(Math.max(value.testTimeoutMs ?? 300_000, 1_000), 1_800_000),
        );
        if (!result.ok) {
          for (const role of merged) {
            patches.set(role, {
              status: "blocked",
              blocker: `test command failed: ${value.testCommand}`,
            });
          }
          issues.push(
            `test command failed (timedOut=${result.timedOut}): ${result.stderr.slice(0, 2_000)}`,
          );
        } else {
          notes.push(`tests: ok (${value.testCommand})`);
        }
      }

      if (issues.length === 0) {
        for (const role of merged) {
          patches.set(role, { status: "done", blocker: "" });
        }
      }

      const markdown = await sync(
        toolkit,
        (latest) => {
          for (const [role, patch] of patches) {
            const entry = findSession(latest, role);
            if (!entry) continue;
            entry.status = patch.status;
            entry.blocker = patch.blocker;
            entry.updatedAt = nowIso();
          }
          return patches.size > 0;
        },
        context.sessionID,
      );
      return {
        content: `merge:${issues.length === 0 ? " ok" : " issues"}\n${notes.join("\n")}${
          issues.length > 0 ? `\nissues:\n${issues.join("\n")}` : ""
        }\n\n${markdown}`,
        metadata: { notes, issues },
      };
    }),
  };

  const cleanup: ToolSpec = {
    name: "cleanup",
    description:
      "Move sessions back to the project root and remove worktrees. Sessions are retained.",
    input: cleanupSchema,
    options: { codemode: true },
    execute: withChief("cleanup", chiefAgentID, async (input, context) => {
      const state = await readTeamState(root);
      const value = input as { roles?: string[]; force?: boolean; deleteBranches?: boolean };
      const selected =
        value.roles && value.roles.length > 0
          ? state.sessions.filter((session) => value.roles!.includes(session.role))
          : state.sessions;
      if (selected.length === 0) throw new Error("no team sessions to clean up");
      await ctx.permission.assert({
        sessionID: context.sessionID,
        agent: context.agent,
        action: "team.cleanup",
        resources: selected.map((session) => session.role),
      });

      const notes: string[] = [];
      const issues: string[] = [];
      const cleaned: string[] = [];
      for (const session of selected) {
        const force = value.force === true;
        if (!force && session.status !== "done" && session.status !== "review") {
          issues.push(`${session.role}: status ${session.status}; use force`);
          continue;
        }
        if (resolve(session.directory) === root) {
          notes.push(`${session.role}: already at project root`);
          continue;
        }
        try {
          assertSafeWorktreePath(root, session.directory);
        } catch (error) {
          issues.push(`${session.role}: ${String(error)}`);
          continue;
        }
        if (existsSync(session.directory) && !(await isClean(session.directory)) && !force) {
          issues.push(`${session.role}: worktree dirty; use force`);
          continue;
        }
        if (session.sessionID) {
          try {
            await ensureProjectSession(ctx, session.sessionID, root, projectID);
            await ctx.session.move({ sessionID: session.sessionID, directory: root });
          } catch (error) {
            issues.push(`${session.role}: session move failed: ${String(error)}`);
            continue;
          }
        }
        const oldDirectory = session.directory;
        if (existsSync(oldDirectory)) {
          try {
            await removeWorktree(root, oldDirectory, force);
          } catch (error) {
            issues.push(`${session.role}: worktree remove failed: ${String(error)}`);
          }
        }
        // Keep an empty placeholder for OpenCode reload: old session events may
        // still point here. team_spawn removes it before creating a real worktree.
        try {
          mkdirSync(oldDirectory, { recursive: true, mode: 0o700 });
        } catch {
          // best effort
        }
        if (value.deleteBranches) {
          try {
            await deleteBranch(root, session.branch, force);
          } catch (error) {
            issues.push(`${session.role}: branch delete failed: ${String(error)}`);
          }
        }
        cleaned.push(session.role);
        notes.push(`${session.role}: worktree removed, session retained`);
      }

      const markdown = await sync(
        toolkit,
        (latest) => {
          for (const role of cleaned) {
            const entry = findSession(latest, role);
            if (!entry) continue;
            entry.directory = root;
            entry.status = "done";
            entry.blocker = "";
            entry.updatedAt = nowIso();
          }
          return cleaned.length > 0;
        },
        context.sessionID,
      );
      return {
        content: `cleanup:${issues.length === 0 ? " ok" : " issues"}\n${notes.join("\n")}${
          issues.length > 0 ? `\nissues:\n${issues.join("\n")}` : ""
        }\n\n${markdown}`,
        metadata: { notes, issues },
      };
    }),
  };

  return [verify, merge, cleanup];
}

/** Keep the block used by mark limits available to callers re-exporting this module. */
export const DELIVERY_BLOCKER_LIMIT = MARK_LIMITS.blocker;