import { fromJsonSchema } from "@modelcontextprotocol/server";

const groups = {
  orgbrain_memory_use_write: {
    description: "Record, evaluate, or revoke evidence-backed memory use. Task success alone does not establish usefulness.",
    actions: {
      record: "orgbrain_memory_use_context_record",
      evaluate: "orgbrain_memory_use_evaluate",
      revoke: "orgbrain_memory_use_revoke"
    }
  },
  orgbrain_memory_integrity_read: {
    description: "Read unresolved integrity issues or episodic aging candidates.",
    actions: {
      issues: "orgbrain_memory_integrity_issues",
      aging_plan: "orgbrain_memory_aging_plan"
    }
  },
  orgbrain_memory_integrity_mutate: {
    description: "Report or review version-specific feedback, or propose or review an evidence-backed memory relation.",
    actions: {
      feedback_report: "orgbrain_memory_feedback_report",
      feedback_review: "orgbrain_memory_feedback_review",
      relation_propose: "orgbrain_memory_relation_propose",
      relation_review: "orgbrain_memory_relation_review"
    }
  },
  orgbrain_attempts_read: {
    description: "Search recorded attempts or read reports about their reuse and outcomes.",
    actions: {
      search: "orgbrain_attempts_search",
      use_report: "orgbrain_attempt_use_report",
      metrics_report: "orgbrain_attempt_metrics_report"
    }
  },
  orgbrain_attempts_write: {
    description: "Record an action attempt, record reuse, or give feedback on a preflight. Public reports remain unverified.",
    actions: {
      record: "orgbrain_attempt_record",
      use_record: "orgbrain_attempt_use_record",
      preflight_feedback: "orgbrain_action_preflight_feedback"
    }
  },
  orgbrain_memory_failure_pattern_write: {
    description: "Create or update a normalized failure pattern without storing prompts or commands.",
    actions: {
      create: "orgbrain_memory_failure_pattern_create",
      update: "orgbrain_memory_failure_pattern_update"
    }
  },
  orgbrain_memory_telemetry_record: {
    description: "Record usage state, observed effects, or the start or outcome of Memory Impact measurement.",
    actions: {
      usage_state: "orgbrain_memory_usage_state_update",
      effect: "orgbrain_memory_effect_record",
      impact_start: "orgbrain_memory_impact_start",
      impact_report: "orgbrain_memory_impact_report"
    }
  },
  orgbrain_business_category_write: {
    description: "Create, update, or deactivate a tenant business category.",
    actions: {
      create: "orgbrain_business_categories_create",
      update: "orgbrain_business_categories_update"
    }
  },
  orgbrain_domain_query: {
    description: "Read relevance-gated domain context with its rationale and evidence, search accessible managed objects, or query local metrics. Cite the trace when the answer uses this memory.",
    actions: {
      context: "orgbrain_domain_context",
      managed_objects: "orgbrain_managed_object_search",
      metrics: "orgbrain_metric_query"
    }
  }
};

const wrappedPayloadFields = {
  orgbrain_memory_use_context_record: "id, usage_item_id, project_id, task_id, work_type, context, evidence, supersedes_id",
  orgbrain_memory_use_evaluate: "id, context_id, proof_id or feedback, supersedes_id",
  orgbrain_memory_use_revoke: "id",
  orgbrain_memory_feedback_report: "memory_id, memory_version, kind (stale or wrong), reason, evidence",
  orgbrain_memory_relation_propose: "from_memory_id, from_version, to_memory_id, to_version, relation (contradicts or fixes), evidence"
};

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function createConsolidatedCatalog(legacyDefinitions) {
  const legacyByName = new Map(legacyDefinitions.map((definition) => [definition.name, definition]));
  const routes = new Map();
  const aliases = new Set();
  const definitions = Object.entries(groups).map(([name, group]) => {
    const actions = new Map(Object.entries(group.actions).map(([action, alias]) => {
      const { inputSchema } = legacyByName.get(alias);
      const wrappedFields = wrappedPayloadFields[alias];
      const fields = wrappedFields ?? Object.keys(inputSchema.properties).filter((field) => field !== "tenant_id").join(", ");
      aliases.add(alias);
      return [action, { alias, fields, wrapped: Boolean(wrappedFields), inputSchema }];
    }));
    routes.set(name, actions);
    const fieldsByAction = Array.from(actions, ([action, { fields }]) => `${action}: ${fields}.`).join(" ");
    return {
      name,
      description: `${group.description} ${fieldsByAction}`,
      inputSchema: {
        type: "object",
        required: ["action"],
        properties: {
          action: { type: "string", enum: [...actions.keys()] },
          tenant_id: { type: "string" },
          payload: {
            type: "object",
            additionalProperties: true,
            description: `Fields by action (legacy schemas in the full profile). ${fieldsByAction}`
          }
        }
      }
    };
  });
  return { definitions, aliases, routes };
}

export async function resolveConsolidatedCall(actions, { action, tenant_id, payload = {} }) {
  const route = actions.get(action);
  if (!route) throw new Error(`unknown MCP action: ${action}`);
  if (!isObject(payload)) throw new Error("MCP action payload must be an object");
  if (route.alias === "orgbrain_memory_feedback_report" || route.alias === "orgbrain_memory_relation_propose") {
    // Accept the single-key wrapper used by callers copying the legacy arguments.
    if (Object.keys(payload).length === 1 && Object.hasOwn(payload, "payload") && isObject(payload.payload)) {
      payload = payload.payload;
    }
  }
  const args = route.wrapped ? { tenant_id, payload } : { ...payload, tenant_id };
  const schema = fromJsonSchema(route.inputSchema);
  const parsed = await schema["~standard"].validate(args);
  if (parsed.issues) {
    throw new Error(`Invalid arguments for ${action}: ${parsed.issues.map(({ message }) => message).join("; ")}`);
  }
  return { name: route.alias, input: parsed.value };
}
