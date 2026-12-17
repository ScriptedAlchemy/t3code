import {
  BUILTIN_CHAT_POLICY_BINDING,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  type ServerSettings,
  type ThreadPolicySelection,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  effectiveThreadPolicyDefault,
  matchingThreadPolicyDefaultChoice,
  threadPolicyDefaultChoices,
  threadPolicyDefaultLabel,
  unmatchedThreadPolicyDefaultLabel,
} from "./threadPolicyDefault.ts";

const projectId = ProjectId.make("fleet");
const declared: ThreadPolicySelection = {
  kind: { pluginId: "example/review", localId: "review", contractVersion: "1" },
  configVersion: 1,
  config: { mode: "thorough" },
};
const withOverride = (
  settings: ServerSettings,
  value: ServerSettings["defaultThreadPolicySelection"],
) => ({
  ...settings,
  projectSettingsOverrides: { [projectId]: { defaultThreadPolicySelection: value } },
});

describe("thread policy default choices", () => {
  it("offers the distribution default only where the server declares one", () => {
    expect(
      threadPolicyDefaultChoices([{ distributionThreadPolicyDefault: declared }, {}]).map(
        (choice) => choice.id,
      ),
    ).toEqual(["builtin"]);
    expect(threadPolicyDefaultChoices([null]).map((choice) => choice.id)).toEqual(["builtin"]);
    expect(threadPolicyDefaultChoices([{}]).map((choice) => choice.id)).toEqual(["builtin"]);
    expect(
      threadPolicyDefaultChoices([{ distributionThreadPolicyDefault: declared }]).map(
        (choice) => choice.id,
      ),
    ).toEqual(["builtin", "distribution"]);
  });

  it("shows the effective selection after project overrides, including an explicit kind", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultThreadPolicySelection: "distribution" as const,
    };
    expect(effectiveThreadPolicyDefault(settings, null)).toBe("distribution");
    expect(effectiveThreadPolicyDefault(settings, projectId)).toBe("distribution");
    expect(effectiveThreadPolicyDefault(withOverride(settings, null), projectId)).toBeNull();
    expect(effectiveThreadPolicyDefault(withOverride(settings, declared), projectId)).toEqual(
      declared,
    );
  });

  it("matches a stored selection to a pick, treating the built-in binding as built-in chat", () => {
    const choices = threadPolicyDefaultChoices([{ distributionThreadPolicyDefault: declared }]);
    expect(matchingThreadPolicyDefaultChoice(choices, null)?.id).toBe("builtin");
    expect(matchingThreadPolicyDefaultChoice(choices, "distribution")?.id).toBe("distribution");
    const builtin: ThreadPolicySelection = {
      kind: BUILTIN_CHAT_POLICY_BINDING.kind,
      configVersion: BUILTIN_CHAT_POLICY_BINDING.configVersion,
      config: BUILTIN_CHAT_POLICY_BINDING.config,
    };
    expect(matchingThreadPolicyDefaultChoice(choices, builtin)?.id).toBe("builtin");
    expect(matchingThreadPolicyDefaultChoice(choices, declared)).toBeUndefined();
    expect(
      matchingThreadPolicyDefaultChoice(threadPolicyDefaultChoices([null]), "distribution"),
    ).toBeUndefined();
  });

  it("labels an unmatched selection so the person can see it and reset it", () => {
    const choices = threadPolicyDefaultChoices([{ distributionThreadPolicyDefault: declared }]);
    expect(unmatchedThreadPolicyDefaultLabel(declared, choices)).toBe("example/review/review");
    expect(
      unmatchedThreadPolicyDefaultLabel("distribution", threadPolicyDefaultChoices([null])),
    ).toBe("Distribution default (not declared by this server)");
    expect(unmatchedThreadPolicyDefaultLabel("distribution", choices)).toBeNull();
    expect(threadPolicyDefaultLabel(choices[1]!)).toBe("Distribution default");
  });
});
