import { describe, expect, it } from "effect-rstest";
import { bindPluginTools, mcpToolPresentation } from "./mcpToolPresentation.ts";

describe("mcpToolPresentation", () => {
  it.each(["javascript:alert(1)"])("ignores an invalid logo %s", (iconUrl) => {
    expect(
      mcpToolPresentation({
        serverName: "weather",
        toolName: "get_weather",
        iconUrl,
        title: "x".repeat(161),
      }),
    ).toEqual({
      title: "get weather",
      toolSource: { key: "mcp:weather", name: "weather", kind: "integration" },
    });
  });

  it("names a T3 plugin's tool as the plugin does, however the provider spells it", () => {
    bindPluginTools(() => [
      { name: "t3_p_example__my-board_save", declaration: { title: "Save the board" } },
    ]);
    const title = (toolName: string) => mcpToolPresentation({ toolName }).title;
    expect(title("mcp__t3-code__t3_p_example__my-board_save")).toBe("Save the board");
    expect(title("mcp__t3_code__t3_p_example__my_board_save")).toBe("Save the board");
    // Another server's tool of that name is not the plugin's.
    expect(title("mcp__other__t3_p_example__my-board_save")).toBe("t3 p example my board save");
    bindPluginTools(() => []);
  });
});
