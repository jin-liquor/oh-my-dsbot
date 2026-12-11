import { findSession, readTeamState } from "@oh-my-team/core";
import { formSchema, permissionSchema } from "./schemas.js";
import {
  ensureProjectSession,
  withChief,
  type TeamToolkit,
  type ToolSpec,
} from "./shared.js";

/** Bridging worker permission requests and forms to the Chief. */
export function interactionTools(toolkit: TeamToolkit): ToolSpec[] {
  const { ctx, chiefAgentID, root, projectID } = toolkit;

  const permission: ToolSpec = {
    name: "permission",
    description:
      "List or answer pending permission requests for team roles, so the Chief can decide without the user.",
    input: permissionSchema,
    options: { codemode: true },
    execute: withChief("permission", chiefAgentID, async (input) => {
      const state = await readTeamState(root);
      const value = input as {
        action: "list" | "reply";
        role?: string;
        requestID?: string;
        decision?: "once" | "always" | "reject";
        message?: string;
      };
      if (value.action === "list") {
        const selected = value.role
          ? state.sessions.filter((session) => session.role === value.role)
          : state.sessions;
        const lines: string[] = [];
        for (const session of selected) {
          if (!session.sessionID) continue;
          await ensureProjectSession(ctx, session.sessionID, root, projectID);
          const requests = await ctx.permission.list({ sessionID: session.sessionID });
          for (const request of requests) {
            lines.push(
              `${session.role}: request=${request.id} action=${request.action} resources=${request.resources.join(",")}${request.message ? ` message=${request.message}` : ""}`,
            );
          }
        }
        return { content: lines.length > 0 ? lines.join("\n") : "permission: none pending" };
      }
      if (!value.role || !value.requestID || !value.decision) {
        throw new Error("reply needs role, requestID and decision");
      }
      const session = findSession(state, value.role);
      if (!session?.sessionID) throw new Error(`role ${value.role} has no session`);
      await ensureProjectSession(ctx, session.sessionID, root, projectID);
      await ctx.permission.reply({
        sessionID: session.sessionID,
        requestID: value.requestID,
        decision: value.decision,
        ...(value.message ? { message: value.message } : {}),
      });
      return { content: `permission: replied ${value.role} ${value.requestID} ${value.decision}` };
    }),
  };

  const form: ToolSpec = {
    name: "form",
    description:
      "List, answer, or cancel pending forms for team roles, so the Chief can decide without the user.",
    input: formSchema,
    options: { codemode: true },
    execute: withChief("form", chiefAgentID, async (input) => {
      const state = await readTeamState(root);
      const formsApi = (ctx.session as unknown as { form?: typeof ctx.session.form }).form;
      if (!formsApi) {
        return { content: "form: not supported by this OpenCode server" };
      }
      const value = input as {
        action: "list" | "reply" | "cancel";
        role?: string;
        formID?: string;
        answer?: Record<string, string | number | boolean | string[]>;
        message?: string;
      };
      if (value.action === "list") {
        const selected = value.role
          ? state.sessions.filter((session) => session.role === value.role)
          : state.sessions;
        const lines: string[] = [];
        for (const session of selected) {
          if (!session.sessionID) continue;
          await ensureProjectSession(ctx, session.sessionID, root, projectID);
          const forms = await formsApi.list({ sessionID: session.sessionID });
          for (const item of forms) {
            lines.push(
              `${session.role}: form=${item.id} title=${item.title} fields=${item.fields.map((field) => field.key).join(",")}`,
            );
          }
        }
        return { content: lines.length > 0 ? lines.join("\n") : "form: none pending" };
      }
      if (!value.role || !value.formID) {
        throw new Error("reply/cancel needs role and formID");
      }
      const session = findSession(state, value.role);
      if (!session?.sessionID) throw new Error(`role ${value.role} has no session`);
      await ensureProjectSession(ctx, session.sessionID, root, projectID);
      if (value.action === "reply") {
        if (!value.answer) throw new Error("reply needs answer");
        await formsApi.reply({
          sessionID: session.sessionID,
          formID: value.formID,
          answer: value.answer,
        });
        return { content: `form: replied ${value.role} ${value.formID}` };
      }
      await formsApi.cancel({
        sessionID: session.sessionID,
        formID: value.formID,
        ...(value.message ? { message: value.message } : {}),
      });
      return { content: `form: cancelled ${value.role} ${value.formID}` };
    }),
  };

  return [permission, form];
}