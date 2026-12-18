import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { search } from "./operation.ts";
import { decodeReply } from "./worker.ts";

it("accepts only symbol text and projects one checkout's reply to relative locations", () => {
  const decodeQuery = Schema.decodeUnknownSync(search.input);
  expect(() => decodeQuery({ text: "main", worktreePath: "/other" })).toThrow();
  const symbol = { name: "main", kind: "function", path: "src/app.ts", startLine: 12 };
  const value = {
    operation: "search",
    checkoutPath: "/project",
    coverage: { state: "partial", filesIndexed: 3, resultLimitReached: false },
    matches: [{ symbol: { ...symbol, signature: "private code" } }],
  };
  const reply = JSON.stringify({ id: 1, value });
  expect(decodeReply(reply, "/project")).toEqual({
    symbols: [symbol],
    filesIndexed: 3,
    resultLimitReached: false,
  });
  expect(() => decodeReply(reply, "/other")).toThrow();
  for (const invalid of [
    { id: 2, value },
    { id: 1, value: { ...value, operation: "callers" } },
    { id: 1, value: { state: "unavailable" } },
    { id: 1, value: { ...value, matches: [{ symbol: { ...symbol, path: "../other.ts" } }] } },
  ]) {
    expect(() => decodeReply(JSON.stringify(invalid), "/project")).toThrow();
  }
});
