import type { OrgPermission } from "@org-brain/shared";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { featureMode } from "../feature-mode";
import type { Env } from "../types";
import { HttpError } from "@org-brain/shared";
import { registerTool, type AgentProps, type ToolHandler } from "./common";

type ConsolidatedTool = {
  permission: "read" | "write";
  projectScoped?: boolean;
  nestedPayloadFields?: Record<string, string>;
  actions: Record<string, string>;
};

const consolidatedTools: Record<string, ConsolidatedTool> = {
  orgbrain_messages_mutate: {
    permission: "write",
    actions: {
      send: "orgbrain_messages_send",
      mark_read: "orgbrain_messages_read",
      ack: "orgbrain_messages_ack",
    }
  },
  orgbrain_project_index_read: {
    permission: "read",
    projectScoped: true,
    actions: {
      common: "orgbrain_project_index_common_read",
      compare: "orgbrain_project_index_compare",
    }
  },
  orgbrain_project_index_write: {
    permission: "write",
    projectScoped: true,
    actions: {
      personal_create: "orgbrain_project_index_personal_create",
      adopt: "orgbrain_project_index_adopt",
      common_publish: "orgbrain_project_index_common_publish",
    }
  },
  orgbrain_memory_use_write: {
    permission: "write",
    nestedPayloadFields: {
      record: "id, usage_item_id, project_id, task_id, work_type, context, evidence",
      evaluate: "id, context_id, proof_id or feedback",
      revoke: "id"
    },
    actions: {
      record: "orgbrain_memory_use_context_record",
      evaluate: "orgbrain_memory_use_evaluate",
      revoke: "orgbrain_memory_use_revoke",
    }
  },
  orgbrain_memory_integrity_read: {
    permission: "read",
    actions: {
      issues: "orgbrain_memory_integrity_issues",
      aging_plan: "orgbrain_memory_aging_plan",
    }
  },
  orgbrain_memory_integrity_mutate: {
    permission: "write",
    actions: {
      feedback_report: "orgbrain_memory_feedback_report",
      feedback_review: "orgbrain_memory_feedback_review",
      relation_propose: "orgbrain_memory_relation_propose",
      relation_review: "orgbrain_memory_relation_review",
    }
  },
  orgbrain_attempts_read: {
    permission: "read",
    actions: {
      search: "orgbrain_attempts_search",
      use_report: "orgbrain_attempt_use_report",
      metrics_report: "orgbrain_attempt_metrics_report",
    }
  },
  orgbrain_attempts_write: {
    permission: "write",
    actions: {
      record: "orgbrain_attempt_record",
      use_record: "orgbrain_attempt_use_record",
      preflight_feedback: "orgbrain_action_preflight_feedback",
    }
  },
  orgbrain_memory_failure_pattern_write: {
    permission: "write",
    actions: {
      create: "orgbrain_memory_failure_pattern_create",
      update: "orgbrain_memory_failure_pattern_update",
    }
  },
  orgbrain_memory_telemetry_record: {
    permission: "write",
    actions: {
      usage_state: "orgbrain_memory_usage_state_update",
      effect: "orgbrain_memory_effect_record",
      impact_start: "orgbrain_memory_impact_start",
      impact_report: "orgbrain_memory_impact_report",
    }
  },
  orgbrain_business_category_write: {
    permission: "write",
    actions: {
      create: "orgbrain_business_categories_create",
      update: "orgbrain_business_categories_update",
    }
  },
  orgbrain_conversation_memories_manage: {
    permission: "write",
    actions: {
      revise: "orgbrain_conversation_memories_revise",
      cancel: "orgbrain_memories_confirmation_cancel",
    }
  },
  orgbrain_memories_maintain: {
    permission: "write",
    actions: {
      refresh: "orgbrain_memories_refresh",
      suppress: "orgbrain_memories_suppress",
    }
  },
  orgbrain_task_read: {
    permission: "read",
    actions: {
      get: "orgbrain_task_get",
      events: "orgbrain_task_events",
    }
  },
  orgbrain_domain_query: {
    permission: "read",
    actions: {
      context: "orgbrain_domain_context",
      managed_objects: "orgbrain_managed_object_search",
      metrics: "orgbrain_metric_query",
    }
  },
};

const legacyAliases = new Set(Object.values(consolidatedTools).flatMap(({ actions }) => Object.values(actions)));

export type McpCatalogView = "interactive" | "full" | "installation";

function isVisible(name: string, env: Env, props: AgentProps): boolean {
  if (legacyAliases.has(name)) return false;
  switch (name) {
    case "orgbrain_resource_search":
      return env.KNOWLEDGE_RESOURCE_INGESTION_ENABLED === "true";
    case "orgbrain_resource_decisions":
    case "orgbrain_decision_resources":
      return env.DECISION_RESOURCE_LINKS_ENABLED === "true";
    case "orgbrain_prompt_recall":
    case "orgbrain_domain_recall_feedback":
      return featureMode(env.DOMAIN_RECALL_MODE) !== "off" || props.clientPurpose === "recall";
    case "orgbrain_memory_commit_verified":
      return featureMode(env.VERIFIED_INGESTION_MODE) !== "off";
    case "orgbrain_memory_extraction_enqueue":
      return props.clientPurpose === "capture";
    case "orgbrain_memories_capture_rationale":
    case "orgbrain_memory_observe":
    case "orgbrain_learning_batch_ingest":
      return props.authSource === "access-service";
    default:
      return true;
  }
}

export class McpToolCatalog {
  private readonly actions = new Map<string, {
    permission: OrgPermission;
    fields: string[];
    run: (input: Record<string, unknown>) => Promise<CallToolResult>;
  }>();

  constructor(
    private readonly server: McpServer,
    private readonly env: Env,
    private readonly props: AgentProps,
    private readonly view: McpCatalogView,
    private readonly onForbidden?: (error: HttpError) => void
  ) {}

  private guard<Args, Result>(handler: (args: Args) => Result | Promise<Result>) {
    const onForbidden = this.onForbidden;
    if (!onForbidden) return handler;
    return async (args: Args) => {
      try {
        return await handler(args);
      } catch (error) {
        if (error instanceof HttpError && error.status === 403) onForbidden(error);
        throw error;
      }
    };
  }

  add<Shape extends z.ZodRawShape>(name: string, shape: Shape, handler: ToolHandler<Shape>, permission: OrgPermission) {
    if (legacyAliases.has(name)) {
      // Consolidated calls share the alias's parser, permissions and audited handler.
      const schema = z.object(shape);
      this.actions.set(name, {
        permission,
        fields: Object.keys(shape).filter(field => field !== "tenant_id"),
        run: async (input) => handler(await schema.parseAsync(input))
      });
    }
    if (this.view === "installation" && !this.props.allowedTools?.includes(name)) return;
    if (this.props.authSource === "legacy-service-token" && this.props.allowedTools &&
        !this.props.allowedTools.includes(name)) return;
    if (this.view !== "interactive" || isVisible(name, this.env, this.props)) {
      registerTool(this.server, name, shape, this.guard(handler), permission);
    }
  }

  registerConsolidatedTools() {
    if (this.view === "installation") return;
    for (const [name, group] of Object.entries(consolidatedTools)) {
      if (this.props.authSource === "legacy-service-token" && this.props.allowedTools &&
          !this.props.allowedTools.includes(name)) continue;
      if (group.projectScoped && this.env.ORGBRAIN_AMP_ENABLED !== "true") continue;

      const actions = new Map(Object.entries(group.actions).map(([action, legacy]) => {
        const definition = this.actions.get(legacy);
        if (!definition || definition.permission !== group.permission) {
          throw new Error(`invalid_mcp_action_mapping:${name}:${action}:${legacy}`);
        }
        const fields = group.nestedPayloadFields?.[action] ?? definition.fields
          .filter(field => !group.projectScoped || field !== "project_id").join(", ");
        return [action, { run: definition.run, fields }];
      }));
      const payloadDescription = [
        "Fields by action (full schemas in ?catalog=full).",
        ...Array.from(actions, ([action, entry]) => `${action}: ${entry.fields || "no fields"}.`)
      ].join(" ");
      const shape = {
        action: z.enum(Object.keys(group.actions) as [string, ...string[]]),
        tenant_id: z.string().optional(),
        payload: z.record(z.string(), z.unknown()).optional().describe(payloadDescription)
      };
      const execute = ({ action, tenant_id, project_id, payload }: z.output<z.ZodObject<typeof shape>> & {
        project_id?: string;
      }) => {
        // The OAuth device guard checks the top-level selectors. A payload
        // cannot redirect an index action to a different tenant or project.
        const args = group.nestedPayloadFields
          ? { payload }
          : { ...payload, ...(group.projectScoped ? { project_id } : {}) };
        return actions.get(action)!.run({ ...args, tenant_id });
      };
      if (group.projectScoped) {
        registerTool(this.server, name, { ...shape, project_id: z.string().trim().min(1).max(256) }, this.guard(execute), group.permission);
      } else {
        registerTool(this.server, name, shape, this.guard(execute), group.permission);
      }
    }
  }
}
