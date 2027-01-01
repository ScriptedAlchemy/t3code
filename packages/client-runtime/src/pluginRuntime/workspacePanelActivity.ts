import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2FileChangeDetail,
  OrchestrationV2FileOperation,
  type OrchestrationV2GetTurnItemInput,
  type OrchestrationV2GetTurnItemResult,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { WorkspaceResource } from "@t3tools/plugin-api/activity";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";

import { executeAtomQuery } from "../state/runtime.ts";

import { WORKSPACE_RESOURCE_TEXT_LIMIT } from "./workspacePanelProtocol.ts";

type ActivityResource = Extract<WorkspaceResource, { kind: "diff" | "command" }>;

const Text = Schema.String.check(Schema.isMaxLength(WORKSPACE_RESOURCE_TEXT_LIMIT));

/**
 * A recorded file change as the panel's diff viewer reads it: the fields web's change renderer
 * uses, and nothing else of the item.
 */
const RecordedChange = Schema.Struct({
  fileName: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4096)),
  status: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(32))),
  diffStr: Schema.optionalKey(Text),
  oldStr: Schema.optionalKey(Text),
  newStr: Schema.optionalKey(Text),
  operation: Schema.optionalKey(OrchestrationV2FileOperation),
  changes: Schema.optionalKey(
    Schema.Array(OrchestrationV2FileChangeDetail).check(Schema.isMaxLength(64)),
  ),
});

/** What the host read for a recorded change or a command's output in a workspace panel. */
export const WorkspaceActivityRead = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), kind: Schema.Literal("diff"), change: RecordedChange }),
  Schema.Struct({
    ok: Schema.Literal(true),
    kind: Schema.Literal("command"),
    input: Text,
    output: Text,
    /** Set when the output was longer than one viewer message; the viewer says so. */
    truncated: Schema.Boolean,
  }),
]);
export type WorkspaceActivityRead = typeof WorkspaceActivityRead.Type;

export type WorkspaceActivityFailure = {
  readonly ok: false;
  readonly code: "unavailable" | "too-large";
};

/**
 * The viewer's copy of a turn item, or why there is none. A recorded change too large for one
 * message is refused whole, since a diff cut short would read as a different change; command
 * output keeps its start and is marked truncated, as the terminal view marks it.
 */
export function workspaceActivityRead(
  resource: ActivityResource,
  item: OrchestrationV2TurnItem | null,
): WorkspaceActivityRead | WorkspaceActivityFailure {
  const unavailable = { ok: false, code: "unavailable" } as const;
  if (item === null || item.id !== resource.itemId) return unavailable;
  if (resource.kind === "diff") {
    if (item.type !== "file_change") return unavailable;
    const { fileName, status, diffStr, oldStr, newStr, operation, changes } = item;
    const size = (diffStr?.length ?? 0) + (oldStr?.length ?? 0) + (newStr?.length ?? 0);
    if (size > WORKSPACE_RESOURCE_TEXT_LIMIT || (changes?.length ?? 0) > 64)
      return { ok: false, code: "too-large" };
    return {
      ok: true,
      kind: "diff",
      change: {
        fileName,
        ...(status === undefined ? {} : { status }),
        ...(diffStr === undefined ? {} : { diffStr }),
        ...(oldStr === undefined ? {} : { oldStr }),
        ...(newStr === undefined ? {} : { newStr }),
        ...(operation === undefined ? {} : { operation }),
        ...(changes === undefined ? {} : { changes }),
      },
    };
  }
  if (item.type !== "command_execution" || item.output === undefined) return unavailable;
  const input = item.input.slice(0, WORKSPACE_RESOURCE_TEXT_LIMIT);
  const room = WORKSPACE_RESOURCE_TEXT_LIMIT - input.length;
  return {
    ok: true,
    kind: "command",
    input,
    output: item.output.slice(0, room),
    truncated: input.length < item.input.length || item.output.length > room,
  };
}

/**
 * Reads a recorded change or a command's output for a workspace panel's viewer through the client's
 * own turn item query, which carries the same permission checks as its timeline.
 */
export function createWorkspaceActivityReader(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly turnItem: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: OrchestrationV2GetTurnItemInput;
  }) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2GetTurnItemResult, unknown>>;
}) {
  return async (
    resource: ActivityResource,
    signal: AbortSignal,
  ): Promise<WorkspaceActivityRead | WorkspaceActivityFailure> => {
    const result = await executeAtomQuery(
      input.registry,
      input.turnItem({
        environmentId: resource.environmentId as EnvironmentId,
        // The live revision follows a running command or a change still being written.
        input: {
          threadId: resource.threadId as ThreadId,
          itemId: resource.itemId as TurnItemId,
          revision: "live",
        },
      }),
      { signal, refresh: true, reportFailure: false },
    );
    if (signal.aborted || result._tag !== "Success") return { ok: false, code: "unavailable" };
    return workspaceActivityRead(resource, result.value.item);
  };
}
