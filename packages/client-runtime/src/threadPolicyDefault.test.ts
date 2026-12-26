import type { ThreadPolicySelection } from "@t3tools/contracts/threadPolicy";
import { describe, expect, it } from "@rstest/core";

import { threadPolicyDefaultChoice, threadPolicyDefaultRows } from "./threadPolicyDefault.ts";

type Target = Parameters<typeof threadPolicyDefaultChoice>[0][number];
const kind = { pluginId: "example/review", localId: "review", contractVersion: "1" };
const custom: ThreadPolicySelection = { kind, configVersion: 1, config: { mode: "thorough" } };
const builtin: ThreadPolicySelection = {
  kind: { pluginId: "t3.chat", localId: "chat", contractVersion: "1" },
  configVersion: 1,
  config: {},
};
const declares = {
  distributionThreadPolicyDefault: kind,
  distributionThreadPolicyDefaultAvailable: true,
};
const cannotRun = { ...declares, distributionThreadPolicyDefaultAvailable: false };
const declaresNone = { distributionThreadPolicyDefaultAvailable: false };
/** Sends only the kind: its plugin is still starting, or the server predates the other field. */
const sendsOnlyKind = { distributionThreadPolicyDefault: kind };
const olderServer = {};
const target = (
  selection: Target["selection"],
  serverConfig: Target["serverConfig"] = declares,
  label = "Desk",
): Target => ({ label, selection, serverConfig, overridden: false });
const saved = (from: Target): Target => ({ ...from, overridden: true });

const refused = "New threads that use it are refused there.";
const noneOn = (names: string) => `No distribution default is declared on ${names}. ${refused}`;
const stoppedOn = (names: string) => `The distribution default cannot run on ${names}. ${refused}`;
const unknownOn = (names: string) =>
  `It is not known whether a distribution default is declared on ${names}.`;

describe("threadPolicyDefaultChoice", () => {
  it.each([
    ["built-in chat is the only choice", [target(null, declaresNone)], null],
    ["an older server uses built-in chat", [target(null, olderServer)], null],
    ["no server is connected", [], null],
    ["a default is declared", [target(null)], [["builtin", "distribution"], "builtin", null, null]],
    [
      "the default is in use",
      [target("distribution")],
      [["builtin", "distribution"], "distribution", null, null],
    ],
    [
      "the built-in kind is saved by name",
      [target(builtin)],
      [["builtin", "distribution"], "builtin", null, null],
    ],
    [
      "a plugin kind is saved",
      [target(custom, declaresNone)],
      [["builtin"], null, "example/review/review", null],
    ],
    [
      "a project saved built-in chat and nothing is declared",
      [saved(target(null, declaresNone))],
      [["builtin"], "builtin", null, null],
    ],
    [
      "the declared default cannot run",
      [target(null, cannotRun)],
      [["builtin", "distribution"], "builtin", null, stoppedOn("Desk")],
    ],
    [
      "the server does not say whether the default runs",
      [target("distribution", sendsOnlyKind)],
      [["builtin", "distribution"], "distribution", null, null],
    ],
    [
      "the default is no longer declared",
      [target("distribution", declaresNone)],
      [["builtin"], null, "Distribution default", noneOn("Desk")],
    ],
    [
      "an older server uses the default",
      [target("distribution", olderServer)],
      [["builtin"], null, "Distribution default", unknownOn("Desk")],
    ],
    [
      "only one of two servers declares a default",
      [target(null), target(null, declaresNone, "Laptop")],
      [["builtin"], "builtin", null, noneOn("Laptop")],
    ],
    [
      "every server has a different problem",
      [
        target("distribution", cannotRun),
        target("distribution", declaresNone, "Laptop"),
        target("distribution", olderServer, "Attic"),
      ],
      [
        ["builtin"],
        null,
        "Distribution default",
        `${stoppedOn("Desk")} ${noneOn("Laptop")} ${unknownOn("Attic")}`,
      ],
    ],
    [
      "targets differ",
      [target(null), target("distribution")],
      [["builtin", "distribution"], "mixed", null, null],
    ],
  ] as const)("offers and explains only what is known when %s", (_name, targets, expected) => {
    const choice = threadPolicyDefaultChoice(targets);
    expect(
      choice && [
        choice.options.map(({ id }) => id),
        choice.mixed ? "mixed" : (choice.selected?.id ?? null),
        choice.other,
        choice.notice,
      ],
    ).toEqual(expected);
  });
});

describe("threadPolicyDefaultRows", () => {
  const choice = threadPolicyDefaultChoice([target(custom)])!;

  it.each([
    [true, false, [true, false, false]],
    [false, false, [true, true, true]],
    [true, true, [true, true, true]],
  ])(
    "locks every row unless the session can run agents (%s, %s)",
    (canOperate, disabled, locked) => {
      const rows = threadPolicyDefaultRows(choice, { canOperate, disabled });
      expect(rows.map((row) => row.disabled)).toEqual(locked);
    },
  );

  it("puts the saved kind first and names the value each row saves", () => {
    const rows = threadPolicyDefaultRows(choice, { canOperate: true, disabled: false });
    expect(rows.map(({ label, selected, value }) => [label, selected, value])).toEqual([
      ["example/review/review", true, undefined],
      ["Built-in chat", false, null],
      ["Distribution default", false, "distribution"],
    ]);
  });
});
