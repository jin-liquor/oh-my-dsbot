import { existsSync } from "node:fs";
import { readTeamState } from "@oh-my-team/core";
import { git } from "../git.js";
import { collectSchema, waitSchema } from "./schemas.js";
import {
  ensureProjectSession,
  liveStatus,
  sleep,
  type TeamToolkit,
  type ToolSpec,
} from "./shared.js";

/** Waiting for workers and reading their final text without a model round trip. */
export function observationTools(toolkit: TeamToolkit): ToolSpec[] {
  const { ctx, root, projectID } = toolkit;

  const wait: ToolSpec = {
    name: "wait",
    description:
      "Wait for selected roles to finish their current task, with a timeout. Does not mark state done.",
    input: waitSchema,
    options: { codemode: true },
    execute: async (input, context) => {
      const state = await readTeamState(root);
      const value = input as { roles?: string[]; timeoutMs?: number; pollMs?: number };
      const selected =
        value.roles && value.roles.length > 0
          ? state.sessions.filter((session) => value.roles!.includes(session.role))
          : state.sessions;
      if (selected.length === 0) throw new Error("no team sessions to wait for");
      for (const session of selected) {
        if (!session.sessionID) continue;
        try {
          await ensureProjectSession(ctx, session.sessionID, root, projectID);
        } catch (error) {
          throw new Error(`${session.role}: ${String(error)}`);
        }
      }
      const timeoutMs = Math.min(Math.max(value.timeoutMs ?? 1_800_000, 1_000), 3_600_000);
      const pollMs = Math.min(Math.max(value.pollMs ?? 2_000, 250), 30_000);
      const deadline = Date.now() + timeoutMs;
      const lines = new Map<string, string>();

      while (true) {
        let finished = 0;
        for (const session of selected) {
          if (!session.sessionID) {
            lines.set(session.role, "no sessionID");
            continue;
          }
          try {
            const live = await liveStatus(ctx, session);
            if (live.final || live.blocked) {
              finished += 1;
              lines.set(
                session.role,
                live.blocked ? "blocked" : `final outcome=${live.outcome ?? "-"}`,
              );
            } else {
              lines.set(session.role, live.running ? "running" : "waiting");
            }
          } catch (error) {
            lines.set(session.role, `error ${String(error)}`);
          }
        }
        const rendered = [...lines.entries()].map(([role, value]) => `${role}: ${value}`).join("\n");
        if (finished === selected.length) {
          return { content: `wait: done\n${rendered}`, metadata: { timedOut: false } };
        }
        if (Date.now() >= deadline) {
          return {
            content: `wait: timeout after ${timeoutMs}ms\n${rendered}`,
            metadata: { timedOut: true },
          };
        }
        await sleep(pollMs, context.signal);
      }
    },
  };

  const collect: ToolSpec = {
    name: "collect",
    description:
      "Read each role's latest assistant text and tool finishes without asking the model to summarize.",
    input: collectSchema,
    options: { codemode: true },
    execute: async (input) => {
      const state = await readTeamState(root);
      const value = input as { roles?: string[]; maxChars?: number };
      const selected =
        value.roles && value.roles.length > 0
          ? state.sessions.filter((session) => value.roles!.includes(session.role))
          : state.sessions;
      if (selected.length === 0) throw new Error("no team sessions to collect");
      const maxChars = Math.min(Math.max(value.maxChars ?? 4_000, 200), 20_000);
      const sections: string[] = [];
      for (const session of selected) {
        if (!session.sessionID) {
          sections.push(`## ${session.role}\nno sessionID`);
          continue;
        }
        const info = await ensureProjectSession(ctx, session.sessionID, root, projectID);
        const directory = info.location.directory;
        const messages = await ctx.session.context({ sessionID: session.sessionID });
        const assistant = [...messages]
          .reverse()
          .find((message) => message.type === "assistant");
        if (!assistant) {
          sections.push(`## ${session.role}\nno assistant message`);
          continue;
        }
        const text = assistant.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n")
          .trim();
        const tools = assistant.content
          .filter((part) => part.type === "tool")
          .map((part) => `${part.name}:${part.state.status}`);
        const clipped =
          text.length > maxChars ? `${text.slice(0, maxChars)}\n...[truncated]` : text;
        let evidence = "";
        if (existsSync(directory)) {
          try {
            const log = await git(directory, ["log", "--oneline", `${state.base}..HEAD`]);
            const stat = await git(directory, ["diff", "--stat", `${state.base}..HEAD`]);
            evidence = `\ncommits:\n${log || "(none)"}\ndiffstat:\n${stat || "(none)"}`;
          } catch {
            evidence = "\ncommits: (unavailable)";
          }
        }
        sections.push(
          `## ${session.role}\nfinish=${assistant.finish ?? "-"} tools=${tools.length > 0 ? tools.join(", ") : "-"}${evidence}\n${clipped || "(no text)"}`,
        );
      }
      return { content: sections.join("\n\n") };
    },
  };

  return [wait, collect];
}