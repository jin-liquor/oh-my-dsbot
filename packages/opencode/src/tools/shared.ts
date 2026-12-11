import { existsSync, lstatSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  assertProjectLocal,
  renderSessionState,
  worktreesDir,
  type TeamSession,
  type TeamState,
} from "@oh-my-team/core";
import { saveAndPublish, type Ctx } from "../state-sync.js";

/** Tools that only the Chief agent may call. */
export const MANAGEMENT_TOOLS = [
  "plan",
  "spawn",
  "send",
  "mark",
  "merge",
  "cleanup",
  "verify",
  "permission",
  "form",
  "publish",
  "migrate",
] as const;

export type ManagementTool = (typeof MANAGEMENT_TOOLS)[number];

/** Structural subset of the OpenCode tool call context these tools rely on. */
export interface ToolRunContext {
  readonly sessionID: string;
  readonly agent?: string;
  readonly signal?: AbortSignal;
}

export interface ToolResult {
  content: string;
  metadata?: Record<string, unknown>;
}

/**
 * The narrow editor surface these modules need. `registerTools` casts the real
 * OpenCode editor once, so the tool modules stay typed without importing the
 * plugin's generic tool types.
 */
export interface ToolSpec {
  name: string;
  description: string;
  input: unknown;
  options?: unknown;
  execute: (input: any, context: ToolRunContext) => Promise<ToolResult>;
}

export interface ToolEditorLike {
  namespace(namespace: { name: string; description: string }): void;
  add(tool: ToolSpec): void;
}

/** Per-registration constants: resolved once instead of per tool call. */
export interface TeamToolkit {
  readonly ctx: Ctx;
  readonly chiefAgentID: string;
  readonly root: string;
  readonly projectID: string;
}

export function requireChief(
  context: { agent?: string },
  chiefAgentID: string,
  tool: ManagementTool,
): void {
  // The legacy "chief" id is kept as a compatibility alias for sessions created
  // before P2-4, but only when the canonical id is the project-derived form.
  // An explicitly configured custom id must not accept the literal "chief".
  const derivedChief = /^team-[0-9a-f]{8}-chief$/.test(chiefAgentID);
  if (context.agent !== chiefAgentID && !(derivedChief && context.agent === "chief")) {
    throw new Error(`team.${tool} is only available to the Chief agent (${chiefAgentID})`);
  }
}

/**
 * Wrap a handler with the Chief authorization check. The check stays the first
 * thing the tool does, so a worker call fails before any side effect.
 */
export function withChief<Input>(
  tool: ManagementTool,
  chiefAgentID: string,
  handler: (input: Input, context: ToolRunContext) => Promise<ToolResult>,
): (input: Input, context: ToolRunContext) => Promise<ToolResult> {
  return async (input, context) => {
    requireChief(context, chiefAgentID, tool);
    return handler(input, context);
  };
}

export function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function files(value: unknown): Array<{ uri: string; name?: string }> {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map((item) => ({
      uri: text(item.uri),
      ...(typeof item.name === "string" ? { name: item.name } : {}),
    }))
    .filter((item) => item.uri.length > 0);
}

export function dedupeFiles(
  items: Array<{ uri: string; name?: string }>,
): Array<{ uri: string; name?: string }> {
  const seen = new Set<string>();
  const result: Array<{ uri: string; name?: string }> = [];
  for (const item of items) {
    if (!item.uri || seen.has(item.uri)) continue;
    seen.add(item.uri);
    result.push(item);
  }
  return result;
}

export interface LiveStatus {
  running: boolean;
  final: boolean;
  blocked: boolean;
  stale: boolean;
  outcome?: string;
  idle?: number;
  busy?: number;
}

export async function liveStatus(ctx: Ctx, session: TeamSession): Promise<LiveStatus> {
  if (!session.sessionID) {
    return { running: false, final: false, blocked: false, stale: false };
  }
  const info = await ctx.session.get({ sessionID: session.sessionID });
  const busy = info.time.busy;
  const idle = info.time.idle;
  const promptedAt = session.promptedAt ? Date.parse(session.promptedAt) : 0;
  const busyActive = busy !== undefined && (idle === undefined || idle < busy);
  const stale = promptedAt > 0 && (idle === undefined || idle < promptedAt);
  if (session.status === "done") {
    return {
      running: false,
      final: true,
      blocked: false,
      stale: false,
      ...(info.outcome ? { outcome: info.outcome } : {}),
      ...(idle !== undefined ? { idle } : {}),
      ...(busy !== undefined ? { busy } : {}),
    };
  }
  const running = busyActive || stale;
  const final =
    !running &&
    Boolean(info.outcome) &&
    (promptedAt === 0 || (idle !== undefined && idle >= promptedAt));
  const blocked = session.status === "blocked" && !running;
  return {
    running,
    final,
    blocked,
    stale,
    ...(info.outcome ? { outcome: info.outcome } : {}),
    ...(idle !== undefined ? { idle } : {}),
    ...(busy !== undefined ? { busy } : {}),
  };
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Deletion is limited to a direct child of .oh-my-team/worktrees/, and the leaf
 * itself must not be a symlink. Lexical project-local checks alone would still
 * allow removing .oh-my-team or another directory inside the project.
 */
export function assertWorktreeChild(root: string, directory: string): void {
  const worktrees = resolve(worktreesDir(root));
  const target = resolve(directory);
  const rel = relative(worktrees, target);
  if (
    !rel ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel) ||
    rel.includes("/") ||
    rel.includes("\\")
  ) {
    throw new Error(`refusing worktree path ${target}: not a direct child of ${worktrees}`);
  }
}

export function assertRemovableWorktree(root: string, directory: string): void {
  assertWorktreeChild(root, directory);
  const target = resolve(directory);
  const info = lstatSync(target);
  if (info.isSymbolicLink()) {
    throw new Error(`refusing to remove symlink worktree ${target}`);
  }
}

/**
 * State paths are untrusted input. Only an existing worktree leaf that is a
 * direct child of worktrees/ may be moved or removed; symlinks are rejected
 * before any git/session side effect so the target is left intact.
 */
export function assertSafeWorktreePath(root: string, directory: string): void {
  assertWorktreeChild(root, directory);
  const target = resolve(directory);
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) {
    throw new Error(`refusing symlinked worktree ${target}`);
  }
}

export async function ensureProjectSession(
  ctx: Ctx,
  sessionID: string,
  root: string,
  projectID: string,
): Promise<Awaited<ReturnType<Ctx["session"]["get"]>>> {
  const info = await ctx.session.get({ sessionID });
  if (info.projectID !== projectID) {
    throw new Error(
      `session ${sessionID} belongs to project ${info.projectID}, not ${projectID}`,
    );
  }
  const directory = info.location.directory;
  assertProjectLocal(root, directory);
  return info;
}

/** Publish state through the serialized mutator, then render the latest view. */
export async function sync(
  toolkit: TeamToolkit,
  update: ((state: TeamState) => boolean | void) | false,
  callerSessionID: string,
): Promise<string> {
  const saved = await saveAndPublish(toolkit.ctx, toolkit.root, update, [callerSessionID]);
  if (!saved) throw new Error(`team state is missing at ${toolkit.root}`);
  return renderSessionState(saved);
}