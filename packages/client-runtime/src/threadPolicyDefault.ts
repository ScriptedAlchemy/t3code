import {
  BUILTIN_CHAT_POLICY_BINDING,
  type ProjectId,
  type ServerConfig,
  type ServerSettings,
  type ThreadPolicyDefaultSelection,
  type ThreadPolicySelection,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { mFallback, msg, type M } from "gt-i18n";

export type ThreadPolicyDefaultChoice =
  | { readonly id: "builtin"; readonly value: null }
  | { readonly id: "distribution"; readonly value: "distribution" };

const sameSelection = (a: ThreadPolicySelection, b: ThreadPolicySelection) =>
  a.kind.pluginId === b.kind.pluginId &&
  a.kind.localId === b.kind.localId &&
  a.kind.contractVersion === b.kind.contractVersion &&
  a.configVersion === b.configVersion &&
  JSON.stringify(a.config) === JSON.stringify(b.config);

const isBuiltin = (selection: ThreadPolicySelection) =>
  sameSelection(selection, {
    kind: BUILTIN_CHAT_POLICY_BINDING.kind,
    configVersion: BUILTIN_CHAT_POLICY_BINDING.configVersion,
    config: BUILTIN_CHAT_POLICY_BINDING.config,
  });

/** The picks a person can make. `"distribution"` only where the server declares a default for it. */
export function threadPolicyDefaultChoices(
  configs: ReadonlyArray<Pick<ServerConfig, "distributionThreadPolicyDefault"> | null | undefined>,
): ReadonlyArray<ThreadPolicyDefaultChoice> {
  return configs.length === 0 ||
    configs.some((config) => config?.distributionThreadPolicyDefault === undefined)
    ? [{ id: "builtin", value: null }]
    : [
        { id: "builtin", value: null },
        { id: "distribution", value: "distribution" },
      ];
}

/** The selection a new thread in `projectId` uses, after project overrides. */
export function effectiveThreadPolicyDefault(
  settings: ServerSettings,
  projectId: ProjectId | null,
): ThreadPolicyDefaultSelection {
  return resolveProjectSettings(settings, projectId).settings.defaultThreadPolicySelection;
}

/** The pick matching a stored selection, or undefined when it is not one a person can make here. */
export function matchingThreadPolicyDefaultChoice(
  choices: ReadonlyArray<ThreadPolicyDefaultChoice>,
  selection: ThreadPolicyDefaultSelection,
): ThreadPolicyDefaultChoice | undefined {
  if (selection === null || (selection !== "distribution" && isBuiltin(selection)))
    return choices.find((choice) => choice.id === "builtin");
  if (selection === "distribution") return choices.find((choice) => choice.id === "distribution");
  return undefined;
}

export function threadPolicyDefaultLabel(
  choice: ThreadPolicyDefaultChoice,
  resolve: M = mFallback,
): string {
  return choice.id === "builtin"
    ? resolve(msg("Built-in chat"))
    : resolve(msg("Distribution default"));
}

/** A stored selection no pick matches: its kind, or why `"distribution"` is not offered. */
export function unmatchedThreadPolicyDefaultLabel(
  selection: ThreadPolicyDefaultSelection,
  choices: ReadonlyArray<ThreadPolicyDefaultChoice>,
  resolve: M = mFallback,
): string | null {
  if (matchingThreadPolicyDefaultChoice(choices, selection) !== undefined) return null;
  if (selection === null || selection === "distribution")
    return resolve(msg("Distribution default (not declared by this server)"));
  return `${selection.kind.pluginId}/${selection.kind.localId}`;
}
