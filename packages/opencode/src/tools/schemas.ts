import { MARK_LIMITS } from "@oh-my-team/core";

export const fileSchema = {
  type: "object",
  properties: {
    uri: { type: "string" },
    name: { type: "string" },
    description: { type: "string" },
  },
  required: ["uri"],
  additionalProperties: false,
} as const;

export const planSchema = {
  type: "object",
  properties: {
    base: { type: "string" },
    goal: { type: "string" },
    acceptance: { type: "array", items: { type: "string" }, maxItems: 20 },
    nonGoals: { type: "array", items: { type: "string" } },
    milestones: { type: "array", items: { type: "string" } },
    communication: { type: "string" },
    risks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          risk: { type: "string" },
          signal: { type: "string" },
          response: { type: "string" },
          owner: { type: "string" },
        },
        required: ["risk", "response"],
        additionalProperties: false,
      },
    },
    workstreams: {
      type: "array",
      maxItems: 50,
      items: {
        type: "object",
        properties: {
          role: { type: "string" },
          title: { type: "string" },
          agent: { type: "string" },
          deliverable: { type: "string" },
          files: { type: "array", items: { type: "string" } },
          dependencies: { type: "array", items: { type: "string" } },
          acceptance: { type: "array", items: { type: "string" } },
        },
        required: ["role", "title", "deliverable", "files", "acceptance"],
        additionalProperties: false,
      },
    },
  },
  required: ["goal", "acceptance", "workstreams"],
  additionalProperties: false,
} as const;

export const spawnSchema = {
  type: "object",
  properties: {
    base: { type: "string" },
    sessions: {
      type: "array",
      maxItems: 20,
      items: {
        type: "object",
        properties: {
          role: { type: "string" },
          title: { type: "string" },
          agent: { type: "string" },
          instructions: { type: "string" },
          hidden: { type: "boolean" },
          color: { type: "string" },
          model: {
            type: "object",
            properties: {
              providerID: { type: "string" },
              id: { type: "string" },
              variant: { type: "string" },
            },
            required: ["providerID", "id"],
            additionalProperties: false,
          },
          permissions: {
            type: "array",
            items: {
              type: "object",
              properties: {
                action: { type: "string" },
                resource: { type: "string" },
                effect: {
                  type: "string",
                  enum: ["allow", "deny", "ask"],
                },
              },
              required: ["action", "resource", "effect"],
              additionalProperties: false,
            },
          },
          branch: { type: "string" },
          task: { type: "string" },
          prompt: { type: "string" },
          files: { type: "array", items: fileSchema },
        },
        required: ["role", "title", "branch", "prompt"],
        additionalProperties: false,
      },
    },
    forwardAttachments: { type: "boolean" },
  },
  required: ["base", "sessions"],
  additionalProperties: false,
} as const;

export const sendSchema = {
  type: "object",
  properties: {
    role: { type: "string" },
    text: { type: "string" },
    task: { type: "string" },
    forwardAttachments: { type: "boolean" },
    files: { type: "array", items: fileSchema },
  },
  required: ["role", "text"],
  additionalProperties: false,
} as const;

export const markSchema = {
  type: "object",
  properties: {
    role: { type: "string" },
    status: {
      type: "string",
      enum: ["planned", "running", "blocked", "review", "done"],
    },
    current: { type: "string", maxLength: MARK_LIMITS.current },
    blocker: { type: "string", maxLength: MARK_LIMITS.blocker },
  },
  required: ["role", "status"],
  additionalProperties: false,
} as const;

export const statusSchema = {
  type: "object",
  properties: {
    role: { type: "string" },
  },
  additionalProperties: false,
} as const;

export const emptySchema = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as const;

export const waitSchema = {
  type: "object",
  properties: {
    roles: { type: "array", items: { type: "string" } },
    timeoutMs: { type: "number" },
    pollMs: { type: "number" },
  },
  additionalProperties: false,
} as const;

export const reportSchema = {
  type: "object",
  properties: {
    roles: { type: "array", items: { type: "string" } },
  },
  additionalProperties: false,
} as const;

export const collectSchema = {
  type: "object",
  properties: {
    roles: { type: "array", items: { type: "string" } },
    maxChars: { type: "number" },
  },
  additionalProperties: false,
} as const;

export const verifySchema = {
  type: "object",
  properties: {
    roles: { type: "array", items: { type: "string" } },
    commands: { type: "array", items: { type: "string" }, maxItems: 50 },
    timeoutMs: { type: "number" },
  },
  required: ["commands"],
  additionalProperties: false,
} as const;

export const mergeSchema = {
  type: "object",
  properties: {
    order: { type: "array", items: { type: "string" } },
    testCommand: { type: "string" },
    testTimeoutMs: { type: "number" },
  },
  additionalProperties: false,
} as const;

export const cleanupSchema = {
  type: "object",
  properties: {
    roles: { type: "array", items: { type: "string" } },
    force: { type: "boolean" },
    deleteBranches: { type: "boolean" },
  },
  additionalProperties: false,
} as const;

export const migrateSchema = {
  type: "object",
  properties: {
    source: { type: "string" },
    force: { type: "boolean" },
  },
  additionalProperties: false,
} as const;

export const permissionSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["list", "reply"] },
    role: { type: "string" },
    requestID: { type: "string" },
    decision: { type: "string", enum: ["once", "always", "reject"] },
    message: { type: "string" },
  },
  required: ["action"],
  additionalProperties: false,
} as const;

export const formSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["list", "reply", "cancel"] },
    role: { type: "string" },
    formID: { type: "string" },
    answer: { type: "object", additionalProperties: true },
    message: { type: "string" },
  },
  required: ["action"],
  additionalProperties: false,
} as const;