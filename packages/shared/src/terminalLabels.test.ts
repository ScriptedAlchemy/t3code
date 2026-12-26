import { describe, expect, it } from "@rstest/core";

import { DEFAULT_TERMINAL_ID } from "@t3tools/contracts/terminal";

import { nextTerminalId } from "./terminalLabels.ts";

describe("nextTerminalId", () => {
  it("skips over taken term-N slots", () => {
    expect(nextTerminalId([DEFAULT_TERMINAL_ID, "term-2", "term-3"])).toBe("term-4");
    expect(nextTerminalId([DEFAULT_TERMINAL_ID, "term-3"])).toBe("term-2");
    expect(nextTerminalId(["term-2", "term-3"])).toBe("term-1");
  });
});
