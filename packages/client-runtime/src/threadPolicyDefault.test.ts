import type { ThreadPolicySelection } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { threadPolicyDefaultChoice } from "./threadPolicyDefault.ts";

const kind = { pluginId: "example/review", localId: "review", contractVersion: "1" };
const custom: ThreadPolicySelection = { kind, configVersion: 1, config: { mode: "thorough" } };
const builtin: ThreadPolicySelection = {
  kind: { pluginId: "t3.chat", localId: "chat", contractVersion: "1" },
  configVersion: 1,
  config: {},
};
const declares = { distributionThreadPolicyDefault: kind };
const target = (
  selection: Parameters<typeof threadPolicyDefaultChoice>[0][number]["selection"],
  serverConfig: Parameters<typeof threadPolicyDefaultChoice>[0][number]["serverConfig"] = declares,
) => ({ selection, serverConfig });

describe("threadPolicyDefaultChoice", () => {
  it.each([
    ["built-in chat is the only choice", [target(null, {})], null],
    ["no server is connected", [], null],
    ["a default is declared", [target(null)], [["builtin", "distribution"], "builtin", null]],
    [
      "the default is in use",
      [target("distribution")],
      [["builtin", "distribution"], "distribution", null],
    ],
    [
      "the built-in kind is saved by name",
      [target(builtin)],
      [["builtin", "distribution"], "builtin", null],
    ],
    ["a plugin kind is saved", [target(custom, {})], [["builtin"], null, "example/review/review"]],
    [
      "the default is no longer declared",
      [target("distribution", {})],
      [["builtin"], null, "Distribution default (not declared by this server)"],
    ],
    [
      "one selected server declares no default",
      [target("distribution"), target("distribution", {})],
      [["builtin"], null, "Distribution default (not declared by this server)"],
    ],
    [
      "targets differ",
      [target(null), target("distribution")],
      [["builtin", "distribution"], "mixed", null],
    ],
  ] as const)("offers only what every server can honor when %s", (_name, targets, expected) => {
    const choice = threadPolicyDefaultChoice(targets);
    expect(
      choice && [
        choice.options.map(({ id }) => id),
        choice.mixed ? "mixed" : (choice.selected?.id ?? null),
        choice.other,
      ],
    ).toEqual(expected);
  });
});
