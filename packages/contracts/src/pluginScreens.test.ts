import { describe, expect, it } from "@rstest/core";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { ForwardCompatibleUnionArray } from "./baseSchemas.ts";
import { PluginScreenItem, PluginScreenView } from "./pluginScreens.ts";

describe("a plugin screen's request row", () => {
  const row = {
    kind: "link",
    label: "Alfie is waiting for you",
    detail: "Approve a command in “Fix the harbor”",
    screenId: "agent",
    parameters: { thread: "t" },
    request: { threadId: "t", requestId: "ask", projectId: "p" },
  } as const;
  const other = { kind: "text", text: "Berta works alone" } as const;
  const { request: _, ...link } = row;

  it("names the request, which must be whole", () => {
    const decode = Schema.decodeUnknownSync(PluginScreenView);
    expect(decode({ sections: [{ items: [row, other] }] })).toEqual({
      sections: [{ items: [row, other] }],
    });
    for (const request of [{ threadId: "t" }, { threadId: "", requestId: "ask" }])
      expect(() => decode({ sections: [{ items: [{ ...row, request }] }] })).toThrow();
  });

  it("is an ordinary link to a client released before it, where a new kind would be lost", () => {
    // That client's items: the same kinds, without the field.
    const [text, linked, ...rest] = PluginScreenItem.members;
    const installed = Schema.decodeUnknownSync(
      Schema.Struct({
        sections: Schema.Array(
          Schema.Struct({
            items: ForwardCompatibleUnionArray(
              [text, linked.mapFields(Struct.omit(["request"])), ...rest],
              "kind",
            ),
          }),
        ),
      }),
    );
    expect(installed({ sections: [{ items: [row, other] }] })).toEqual({
      sections: [{ items: [link, other] }],
    });
    const asKind = { ...row, kind: "runtime-request" };
    expect(installed({ sections: [{ items: [asKind, other] }] })).toEqual({
      sections: [{ items: [other] }],
    });
  });
});
