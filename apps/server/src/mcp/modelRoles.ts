import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpModelRole,
  OrchestratorMcpTargetOptions,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import type { ResolvedModelRole } from "@t3tools/shared/modelRoles";

const RoleSeat = Schema.Union([
  Schema.Struct({ inherit: Schema.Literal(true) }),
  Schema.Struct({
    auto: Schema.Literal(true),
    effort: Schema.optionalKey(Schema.Literals(["low", "medium", "high", "xhigh", "max"])),
  }),
  Schema.Struct({
    providerInstanceId: ProviderInstanceId,
    model: TrimmedNonEmptyString,
    options: Schema.optionalKey(OrchestratorMcpTargetOptions),
  }),
]);

export const ModelRolesUpdateInput = Schema.Struct({
  roles: Schema.optionalKey(
    Schema.Record(
      TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
      Schema.NullOr(Schema.NonEmptyArray(RoleSeat).check(Schema.isMaxLength(8))),
    ),
  ),
  preferences: ServerSettingsPatch.fields.setPluginModelPreferences,
  exclusions: ServerSettingsPatch.fields.setPluginModelExclusions,
});
export type ModelRolesUpdateInput = typeof ModelRolesUpdateInput.Type;

export const ModelRolesUpdateResult = Schema.Struct({
  modelRoles: Schema.Array(OrchestratorMcpModelRole),
});

export function modelRoleView({
  id,
  role,
  chosen,
  seats,
}: ResolvedModelRole): OrchestratorMcpModelRole {
  return {
    id,
    title: role.title,
    ...(role.description === undefined ? {} : { description: role.description }),
    kind: role.kind,
    chosenByUser: chosen,
    seats: seats.map((seat) => {
      switch (seat.kind) {
        case "inherit":
          return { inherit: true };
        case "unavailable":
          return {
            unavailable: seat.wanted,
            reason: seat.reason,
            ...(seat.auto && { auto: true as const }),
          };
        case "model":
          return {
            providerInstanceId: seat.selection.instanceId,
            model: seat.selection.model,
            ...(seat.selection.options?.length ? { options: seat.selection.options } : {}),
            ...(seat.note === undefined ? {} : { note: seat.note }),
            ...(seat.auto && { auto: true as const }),
          };
      }
    }),
  };
}
