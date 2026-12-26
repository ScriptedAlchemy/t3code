import type { ServerConfig } from "@t3tools/contracts/server";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  type ThreadPolicyDefaultSelection,
} from "@t3tools/contracts/threadPolicy";
import * as Equal from "effect/Equal";
import { mSource, msg, type M } from "gt-i18n";

interface ThreadPolicyDefaultOption {
  readonly id: "builtin" | "distribution";
  readonly value: null | "distribution";
  readonly label: string;
  readonly description: string;
}

interface ThreadPolicyDefaultTarget {
  /** Names the environment in a notice. */
  readonly label: string;
  readonly serverConfig:
    | Pick<
        ServerConfig,
        "distributionThreadPolicyDefault" | "distributionThreadPolicyDefaultAvailable"
      >
    | null
    | undefined;
  readonly selection: ThreadPolicyDefaultSelection;
  /** The project saves its own value, which must stay visible to be removed. */
  readonly overridden: boolean;
}

interface ThreadPolicyDefaultChoice {
  readonly options: ReadonlyArray<ThreadPolicyDefaultOption>;
  /** The option every target uses; `null` when they differ or use something not offered. */
  readonly selected: ThreadPolicyDefaultOption | null;
  readonly mixed: boolean;
  /** Names a shared default that is not one of the options. */
  readonly other: string | null;
  /** Where the distribution's default is missing, unusable or not reported. */
  readonly notice: string | null;
}

const { kind, configVersion, config } = BUILTIN_CHAT_POLICY_BINDING;

function distributionDefaultState({ serverConfig }: ThreadPolicyDefaultTarget) {
  const available = serverConfig?.distributionThreadPolicyDefaultAvailable;
  if (serverConfig?.distributionThreadPolicyDefault)
    return available === false ? "unavailable" : "declared";
  return available === undefined ? "unknown" : "undeclared";
}

/**
 * The "Default thread type" setting for the selected targets, or `null` when built-in chat is in
 * use, no project saved it, and no server declares another default. `"distribution"` is offered
 * only where every server declares one.
 */
export function threadPolicyDefaultChoice(
  targets: ReadonlyArray<ThreadPolicyDefaultTarget>,
  resolve: M = mSource,
): ThreadPolicyDefaultChoice | null {
  const selections = targets.map(({ selection }) =>
    Equal.equals(selection, { kind, configVersion, config }) ? null : selection,
  );
  const current = selections[0];
  if (current === undefined) return null;
  const kinds = targets.flatMap(
    ({ serverConfig }) => serverConfig?.distributionThreadPolicyDefault ?? [],
  );
  if (
    kinds.length === 0 &&
    selections.every((selection) => selection === null) &&
    !targets.some(({ overridden }) => overridden)
  )
    return null;

  const options: ReadonlyArray<ThreadPolicyDefaultOption> = [
    {
      id: "builtin",
      value: null,
      label: resolve(msg("Built-in chat")),
      description: resolve(msg("Start new threads as ordinary chats.")),
    },
    ...(kinds.length === targets.length
      ? [
          {
            id: "distribution",
            value: "distribution",
            label: resolve(msg("Distribution default")),
            description: [
              ...new Set(kinds.map(({ pluginId, localId }) => `${pluginId}/${localId}`)),
            ].join(", "),
          } as const,
        ]
      : []),
  ];
  const mixed = selections.some((selection) => !Equal.equals(selection, current));
  const selected = mixed ? null : (options.find(({ value }) => value === current) ?? null);

  const labelsIn = (state: ReturnType<typeof distributionDefaultState>) =>
    [
      ...new Set(
        targets
          .filter((target) => distributionDefaultState(target) === state)
          .map(({ label }) => label),
      ),
    ].join(", ");
  const unavailable = labelsIn("unavailable");
  const undeclared = labelsIn("undeclared");
  const unknown = labelsIn("unknown");
  const notices =
    kinds.length > 0 || selections.includes("distribution")
      ? [
          unavailable &&
            resolve(
              msg`The distribution default cannot run on ${{ environments: unavailable }}. New threads that use it are refused there.`,
            ),
          undeclared &&
            resolve(
              msg`No distribution default is declared on ${{ environments: undeclared }}. New threads that use it are refused there.`,
            ),
          unknown &&
            resolve(
              msg`It is not known whether a distribution default is declared on ${{ environments: unknown }}.`,
            ),
        ].filter(Boolean)
      : [];
  return {
    options,
    selected,
    mixed,
    other:
      mixed || selected !== null || current === null
        ? null
        : current === "distribution"
          ? resolve(msg("Distribution default"))
          : `${current.kind.pluginId}/${current.kind.localId}`,
    notice: notices.length === 0 ? null : notices.join(" "),
  };
}

/** The setting's rows in both mobile apps. Only a session that can run agents may change it. */
export function threadPolicyDefaultRows(
  { options, selected, other }: ThreadPolicyDefaultChoice,
  { canOperate, disabled }: { readonly canOperate: boolean; readonly disabled: boolean },
) {
  const current =
    other === null
      ? []
      : [{ id: "other", label: other, value: undefined, selected: true, disabled: true }];
  return [
    ...current,
    ...options.map((option) => ({
      ...option,
      selected: option === selected,
      disabled: disabled || !canOperate,
    })),
  ];
}
