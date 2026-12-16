import * as Schema from "effect/Schema";

export class OrchestrationEffectExecutionError extends Schema.TaggedError<OrchestrationEffectExecutionError>()(
  "OrchestrationEffectExecutionError",
  {
    effectId: Schema.String,
    effectType: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const isOrchestrationEffectExecutionError = Schema.is(OrchestrationEffectExecutionError);
