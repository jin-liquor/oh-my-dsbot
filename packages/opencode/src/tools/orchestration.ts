import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  createProjectWorktree,
  findSession,
  MARK_LIMITS,
  markSession,
  nowIso,
  readPlan,
  readTeamState,
  type RolePermission,
  type TeamSession,
  type TeamStatus,
  worktreePath,
} from "@oh-my-team/core";
import { ensureRoleAgent } from "../agents.js";
import { callerAttachments } from "../attachments.js";
import { loadOrCreateState } from "../state-sync.js";
import { markSchema, sendSchema, spawnSchema } from "./schemas.js";
import {
  assertRemovableWorktree,
  dedupeFiles,
  ensureProjectSession,
  files,
  sync,
  withChief,
  type TeamToolkit,
  type ToolSpec,
} from "./shared.js";

/** Spawning workers, sending follow-up work, and marking status. */
export function orchestrationTools(toolkit: TeamToolkit): ToolSpec[] {
  const { ctx, chiefAgentID, root, projectID } = toolkit;

  const spawn: ToolSpec = {
    name: "spawn",
    description:
      "Create or reuse project-local worktrees and top-level sessions, send prompts, and publish SESSION_STATE.md.",
    input: spawnSchema,
    options: { codemode: true },
    execute: withChief("spawn", chiefAgentID, async (input, context) => {
      const value = input as {
        base: string;
        forwardAttachments?: boolean;
        sessions: Array<{
          role: string;
          title: string;
          agent?: string;
          instructions?: string;
          hidden?: boolean;
          color?: string;
          model?: { providerID: string; id: string; variant?: string };
          permissions?: RolePermission[];
          branch: string;
          task?: string;
          prompt: string;
          files?: unknown;
        }>;
      };
      if (!value.base || !Array.isArray(value.sessions) || value.sessions.length === 0) {
        throw new Error("base and at least one session are required");
      }
      if (value.sessions.length > 20) {
        throw new Error("spawn supports at most 20 sessions");
      }
      const state = await loadOrCreateState(root, value.base);
      if (state.base !== value.base) {
        throw new Error(`state base ${state.base} != ${value.base}`);
      }

      type Prepared = {
        role: string;
        sessionID: string;
        agentID: string;
        prompt: string;
        files: Array<{ uri: string; name?: string }>;
        task: string;
      };

      const lines: string[] = [];
      const prepared: Prepared[] = [];
      const plannedEntries = new Map<string, TeamSession>();
      const warnings: string[] = [];
      const caller = await ctx.session.get({ sessionID: context.sessionID });
      const inheritedModel = caller.model;
      const plan = await readPlan(root);
      if (plan?.base && plan.base !== value.base) {
        warnings.push(`plan base ${plan.base} != spawn base ${value.base}`);
      }
      const plannedRoles = new Set(
        plan?.plan.workstreams.map((workstream) => workstream.role) ?? [],
      );
      const forwarded =
        value.forwardAttachments === false
          ? []
          : await callerAttachments(ctx, context.sessionID, root);

      for (const spec of value.sessions) {
        if (!spec.role || !spec.title || !spec.branch || !spec.prompt) {
          throw new Error("each session needs role, title, branch and prompt");
        }
        // Validate the role before ensureRoleAgent writes prompt/memory files.
        const directory = worktreePath(root, spec.role);
        const ensured = await ensureRoleAgent(ctx, root, {
          role: spec.role,
          title: spec.title,
          ...(spec.agent ? { agent: spec.agent } : {}),
          ...(spec.instructions ? { instructions: spec.instructions } : {}),
          ...(spec.hidden !== undefined ? { hidden: spec.hidden } : {}),
          ...(spec.color ? { color: spec.color } : {}),
          ...(spec.model ? { model: spec.model } : {}),
          ...(spec.permissions ? { permissions: spec.permissions } : {}),
        });
        if (ensured.warning) warnings.push(ensured.warning);
        if (plan && !plannedRoles.has(spec.role)) {
          warnings.push(`role ${spec.role} is not in the saved plan`);
        }

        const existing = findSession(state, spec.role);
        if (!existsSync(directory) || !existsSync(join(directory, ".git"))) {
          if (existsSync(directory)) {
            assertRemovableWorktree(root, directory);
            rmSync(directory, { recursive: true, force: true });
          }
          await createProjectWorktree({
            projectRoot: root,
            base: value.base,
            branch: spec.branch,
            role: spec.role,
          });
        }

        const model = spec.model ?? inheritedModel;
        let sessionID = existing?.sessionID;
        if (sessionID) {
          try {
            const info = await ensureProjectSession(ctx, sessionID, root, projectID);
            await ctx.session.move({ sessionID, directory });
            await ctx.session.update({ sessionID, title: spec.title });
            if (info.agent !== ensured.agentID) {
              await ctx.session.switchAgent({ sessionID, agent: ensured.agentID });
            }
            if (
              model &&
              (info.model?.providerID !== model.providerID ||
                info.model?.id !== model.id ||
                info.model?.variant !== model.variant)
            ) {
              await ctx.session.switchModel({ sessionID, model });
            }
          } catch {
            sessionID = undefined;
          }
        }
        if (!sessionID) {
          const created = await ctx.session.create({
            title: spec.title,
            location: { directory },
            agent: ensured.agentID,
            ...(model ? { model } : {}),
            metadata: {
              "oh-my-team": {
                role: spec.role,
                agent: ensured.agentID,
                projectRoot: root,
              },
            },
          });
          sessionID = created.id;
          await ensureProjectSession(ctx, sessionID, root, projectID);
        }

        const entry: TeamSession = {
          role: spec.role,
          title: spec.title,
          agent: ensured.agentID,
          agentManaged: ensured.managed,
          branch: spec.branch,
          directory,
          sessionID,
          status: "planned",
          current: (spec.task ?? spec.prompt.split("\n")[0] ?? "").slice(0, MARK_LIMITS.current),
          blocker: "",
          updatedAt: nowIso(),
        };
        plannedEntries.set(spec.role, entry);
        lines.push(`${spec.role} -> ${sessionID} (agent=${ensured.agentID})`);
        const explicit = files(spec.files);
        prepared.push({
          role: spec.role,
          sessionID,
          agentID: ensured.agentID,
          prompt: spec.prompt,
          files: dedupeFiles(explicit.length > 0 ? explicit : forwarded),
          task: entry.current,
        });
      }

      // Publish before prompting so every worker sees the state on its first call.
      await sync(
        toolkit,
        (latest) => {
          if (latest.base !== value.base) {
            throw new Error(`state base ${latest.base} != ${value.base}`);
          }
          // Wake the session that spawned the workers when they finish.
          latest.managerSessionID = context.sessionID;
          for (const entry of plannedEntries.values()) {
            const index = latest.sessions.findIndex((item) => item.role === entry.role);
            if (index === -1) latest.sessions.push(entry);
            else latest.sessions[index] = { ...latest.sessions[index], ...entry };
          }
          return true;
        },
        context.sessionID,
      );

      const errors: string[] = [];
      const failedRoles = new Map<string, string>();
      const ready: Array<{ item: Prepared; busy: boolean }> = [];
      for (const item of prepared) {
        try {
          const info = await ctx.session.get({ sessionID: item.sessionID });
          const busy =
            info.time.busy !== undefined &&
            (info.time.idle === undefined || info.time.idle < info.time.busy);
          ready.push({ item, busy });
        } catch (error) {
          failedRoles.set(item.role, String(error));
          errors.push(`${item.role}: ${String(error)}`);
        }
      }

      // Mark running before prompting so a fast worker completion cannot be
      // overwritten by a stale spawn snapshot.
      if (ready.length > 0) {
        const promptedAt = nowIso();
        await sync(
          toolkit,
          (latest) => {
            let changed = false;
            for (const { item } of ready) {
              const entry = findSession(latest, item.role);
              if (!entry) continue;
              entry.promptedAt = promptedAt;
              entry.status = "running";
              entry.current = item.task;
              entry.blocker = "";
              entry.updatedAt = promptedAt;
              changed = true;
            }
            return changed;
          },
          context.sessionID,
        );
      }

      for (const { item, busy } of ready) {
        try {
          await ctx.session.prompt({
            sessionID: item.sessionID,
            text: item.prompt,
            delivery: busy ? "queue" : "steer",
            ...(item.files.length > 0 ? { files: item.files } : {}),
            metadata: {
              "oh-my-team": {
                role: item.role,
                agent: item.agentID,
                projectRoot: root,
              },
            },
          });
        } catch (error) {
          failedRoles.set(item.role, String(error));
          errors.push(`${item.role}: ${String(error)}`);
        }
      }

      if (failedRoles.size > 0) {
        await sync(
          toolkit,
          (latest) => {
            let changed = false;
            for (const [role, blocker] of failedRoles) {
              const entry = findSession(latest, role);
              if (!entry) continue;
              entry.status = "blocked";
              entry.blocker = blocker.slice(0, MARK_LIMITS.blocker);
              entry.updatedAt = nowIso();
              changed = true;
            }
            return changed;
          },
          context.sessionID,
        );
      }

      const markdown = await sync(toolkit, false, context.sessionID);
      const warningText = warnings.length > 0 ? `\nwarnings:\n${warnings.join("\n")}` : "";
      const errorText = errors.length > 0 ? `\nerrors:\n${errors.join("\n")}` : "";
      return {
        content: `spawned:\n${lines.join("\n")}${warningText}${errorText}\n\n${markdown}`,
        metadata: { sessions: lines, errors, warnings },
      };
    }),
  };

  const send: ToolSpec = {
    name: "send",
    description: "Send a follow-up task to one existing role and mark it running.",
    input: sendSchema,
    options: { codemode: true },
    execute: withChief("send", chiefAgentID, async (input, context) => {
      const value = input as {
        role: string;
        text: string;
        task?: string;
        forwardAttachments?: boolean;
        files?: unknown;
      };
      const state = await readTeamState(root);
      const session = findSession(state, value.role);
      if (!session?.sessionID) throw new Error(`role ${value.role} has no session`);
      const info = await ensureProjectSession(ctx, session.sessionID, root, projectID);
      const busy =
        info.time.busy !== undefined &&
        (info.time.idle === undefined || info.time.idle < info.time.busy);
      const explicit = files(value.files);
      const forwarded =
        explicit.length === 0 && value.forwardAttachments !== false
          ? await callerAttachments(ctx, context.sessionID, root)
          : [];
      const promptFiles = dedupeFiles(explicit.length > 0 ? explicit : forwarded);
      const promptedAt = nowIso();
      // Mark running before sending so an immediate completion event is not
      // overwritten by a later write based on this call's earlier snapshot.
      await markSession(root, state, value.role, {
        status: "running",
        current: value.task ?? value.text.split("\n")[0]?.slice(0, 120) ?? "",
        blocker: "",
        promptedAt,
      });
      try {
        await ctx.session.prompt({
          sessionID: session.sessionID,
          text: value.text,
          delivery: busy ? "queue" : "steer",
          ...(promptFiles.length > 0 ? { files: promptFiles } : {}),
          metadata: {
            "oh-my-team": {
              role: value.role,
              agent: session.agent ?? null,
              projectRoot: root,
            },
          },
        });
      } catch (error) {
        await markSession(root, state, value.role, {
          status: "blocked",
          blocker: String(error),
          promptedAt,
        }).catch(() => undefined);
        throw error;
      }
      const markdown = await sync(toolkit, false, context.sessionID);
      return { content: `sent: ${value.role}\n\n${markdown}` };
    }),
  };

  const mark: ToolSpec = {
    name: "mark",
    description: "Update one role's status, current task, and blocker.",
    input: markSchema,
    options: { codemode: true },
    execute: withChief("mark", chiefAgentID, async (input, context) => {
      const value = input as {
        role: string;
        status: TeamStatus;
        current?: string;
        blocker?: string;
      };
      if (value.current !== undefined && value.current.length > MARK_LIMITS.current) {
        throw new Error(`current exceeds ${MARK_LIMITS.current} characters`);
      }
      if (value.blocker !== undefined && value.blocker.length > MARK_LIMITS.blocker) {
        throw new Error(`blocker exceeds ${MARK_LIMITS.blocker} characters`);
      }
      const state = await readTeamState(root);
      await markSession(root, state, value.role, {
        status: value.status,
        ...(value.current !== undefined ? { current: value.current } : {}),
        ...(value.blocker !== undefined
          ? { blocker: value.blocker }
          : value.status === "blocked"
            ? {}
            : { blocker: "" }),
      });
      const markdown = await sync(toolkit, false, context.sessionID);
      return { content: `marked: ${value.role} -> ${value.status}\n\n${markdown}` };
    }),
  };

  return [spawn, send, mark];
}