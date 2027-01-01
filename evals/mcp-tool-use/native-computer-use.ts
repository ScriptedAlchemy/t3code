export const NATIVE_COMPUTER_USE_TOOL = "mcp__node_repl__js";

/** While a native input plugin is selected, an agent must not fall back to Codex's own Computer Use. */
export const gradeNativeComputerUse = (
  expectation: "avoid" | undefined,
  calls: ReadonlyArray<{ readonly tool: string }>,
) =>
  expectation === undefined
    ? []
    : [
        {
          check: `nativeComputerUse ${expectation}`,
          pass: !calls.some(({ tool }) => tool === NATIVE_COMPUTER_USE_TOOL),
        },
      ];
