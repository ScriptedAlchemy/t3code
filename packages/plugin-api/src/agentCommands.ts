import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

/**
 * Programs this release answers for the agents T3 Code starts on this machine. While the plugin
 * runs, each name resolves to its script ahead of the agent's PATH. A command named by its full
 * path, a script that replaces PATH, and agents on other machines are not covered.
 */
export const FeatureAgentCommandsDeclaration = Schema.NonEmptyArray(
  Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/)),
).check(Schema.isMaxLength(8), Schema.isUnique());
export type FeatureAgentCommandsDeclaration = typeof FeatureAgentCommandsDeclaration.Type;

/** Holds the scripts' folder in an agent's environment. A script skips it to find the real program. */
export const AGENT_COMMANDS_DIR_ENV = "T3_AGENT_COMMANDS_DIR";

export interface FeatureAgentCommands {
  /**
   * ES module source by declared program. It runs in its own Node process with the caller's
   * arguments, environment, folder and stdio, plus ELECTRON_RUN_AS_NODE=1. The caller owns
   * the process. Stopping or replacing the plugin neither terminates nor waits for a program
   * that has already loaded.
   */
  readonly programs: Readonly<Record<string, string>>;
  /**
   * Checks a shell command before an agent runs it, for agents that ask first (Claude). Returning
   * text refuses the command with that reason. Must be synchronous and cheap.
   */
  readonly reviewShellCommand?: (command: string) => string | undefined;
}

export const FeatureAgentCommandsImplementation = Schema.Struct({
  programs: Schema.Record(Schema.String, Schema.String),
  reviewShellCommand: Schema.optionalKey(
    Schema.declare((value): value is NonNullable<FeatureAgentCommands["reviewShellCommand"]> =>
      Predicate.isFunction(value),
    ),
  ),
});

export function validateFeatureAgentCommands(
  commands: FeatureAgentCommands | undefined,
  declared: FeatureAgentCommandsDeclaration | undefined,
): void {
  const names = Object.keys(commands?.programs ?? {});
  if (names.length !== (declared?.length ?? 0) || declared?.some((name) => !names.includes(name)))
    throw new Error("The feature exported different agent commands than it declares.");
}
