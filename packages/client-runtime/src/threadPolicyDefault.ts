import {
  BUILTIN_CHAT_POLICY_BINDING,
  type ServerConfig,
  type ThreadPolicyDefaultSelection,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { mSource, msg, type M } from "gt-i18n";

interface ThreadPolicyDefaultOption {
  readonly id: "builtin" | "distribution";
  readonly value: null | "distribution";
  readonly label: string;
  readonly description: string;
}

interface ThreadPolicyDefaultChoice {
  readonly options: ReadonlyArray<ThreadPolicyDefaultOption>;
  /** The option every target uses; `null` when they differ or use something not offered. */
  readonly selected: ThreadPolicyDefaultOption | null;
  readonly mixed: boolean;
  /** Names a shared default that is not one of the options. */
  readonly other: string | null;
}

const { kind, configVersion, config } = BUILTIN_CHAT_POLICY_BINDING;

/**
 * The "Default thread type" setting for the selected targets, or `null` when built-in chat is in
 * use and the only choice. `"distribution"` is offered only where every server declares a default.
 */
export function threadPolicyDefaultChoice(
  targets: ReadonlyArray<{
    readonly serverConfig: Pick<ServerConfig, "distributionThreadPolicyDefault"> | null | undefined;
    readonly selection: ThreadPolicyDefaultSelection;
  }>,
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
  const offered = kinds.length === targets.length;
  if (!offered && selections.every((selection) => selection === null)) return null;

  const options: ReadonlyArray<ThreadPolicyDefaultOption> = [
    {
      id: "builtin",
      value: null,
      label: resolve(msg("Built-in chat")),
      description: resolve(msg("Start new threads as ordinary chats.")),
    },
    ...(offered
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
  return {
    options,
    selected,
    mixed,
    other:
      mixed || selected !== null || current === null
        ? null
        : current === "distribution"
          ? resolve(msg("Distribution default (not declared by this server)"))
          : `${current.kind.pluginId}/${current.kind.localId}`,
  };
}
