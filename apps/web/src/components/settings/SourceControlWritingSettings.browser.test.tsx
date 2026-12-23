import { render } from "../../../test/render";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch, resolveModelPreferences } from "@t3tools/shared/serverSettings";
import { StrictMode, type ReactNode } from "react";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import "../../index.css";
import type { ScopedSettingsPatch } from "./scopedSettings";

type WritingStyle = typeof DEFAULT_UNIFIED_SETTINGS.sourceControlWritingStyle;
const state = rs.hoisted(() => ({
  styles: [] as WritingStyle[],
  settings: {} as UnifiedSettings,
  providers: [] as ServerProvider[],
  otherProviders: null as ServerProvider[] | null,
  connected: false,
  updateSettings: rs.fn<(patch: ScopedSettingsPatch) => void>(),
}));

function environment() {
  return state.connected
    ? {
        environmentId: EnvironmentId.make("writing-settings"),
        label: "Writing environment",
        connection: { phase: "connected" as const },
        serverConfig: { settings: state.settings },
      }
    : null;
}

function environments() {
  const selected = environment();
  if (!selected) return [];
  return [
    selected,
    ...(state.otherProviders === null
      ? []
      : [{ ...selected, environmentId: EnvironmentId.make("other-writing-settings") }]),
  ];
}

rs.mock(import("@tanstack/react-router"), () => ({
  ...actualTanstackReactRouter,
  useNavigate: (() => rs.fn()) as never,
}));
rs.mock(import("./useScopedSettings"), () => ({
  ...actualUseScopedSettings,
  useScopedSettings: (() => ({
    ...state.settings,
    sourceControlWritingStyle: state.styles[0],
  })) as never,
  useScopedSettingsMixed: (keys) =>
    state.styles.length > 1 &&
    !keys.includes("reviewGuidesEnabled") &&
    JSON.stringify(state.styles[0]) !== JSON.stringify(state.styles[1]),
  useUpdateScopedSettings: () => state.updateSettings,
}));
rs.mock(import("./SettingsScopeContext"), () => ({
  ...actualSettingsScopeContext,
  useSettingsScope: (() => {
    const selected = environment();
    const connected = environments();
    const targets = (selected ? connected : [null]).flatMap((targetEnvironment) =>
      state.styles.map((style) => ({
        environmentId: targetEnvironment?.environmentId,
        projectId: null,
        settings: { ...state.settings, sourceControlWritingStyle: style },
      })),
    );
    return {
      scope: { kind: "all", environmentIds: connected.map((entry) => entry.environmentId) },
      environment: selected,
      connectedEnvironments: connected,
      targets,
      target: selected ? targets[0] : null,
    };
  }) as never,
}));
rs.mock(import("../../state/environments"), () => ({
  ...actualStateEnvironments,
  useEnvironmentProviders: () =>
    new Map([
      [EnvironmentId.make("writing-settings"), state.providers],
      ...(state.otherProviders === null
        ? []
        : [[EnvironmentId.make("other-writing-settings"), state.otherProviders] as const]),
    ]),
  useEnvironments: (() => ({ environments: environments() })) as never,
}));
rs.mock(import("./settingsLayout"), () => ({
  ...actualSettingsLayout,
  SettingsRow: ({ title, control, resetAction, children }) => (
    <div>
      <h3>{title}</h3>
      {control}
      {resetAction}
      {children}
    </div>
  ),
  SettingsSection: (({ children }: { children: ReactNode }) => children) as never,
}));

import { SourceControlWritingSettingsSection } from "./SourceControlWritingSettings";
import * as actualTanstackReactRouter from "@tanstack/react-router" with { rstest: "importActual" };
import * as actualUseScopedSettings from "./useScopedSettings" with { rstest: "importActual" };
import * as actualSettingsScopeContext from "./SettingsScopeContext" with {
  rstest: "importActual",
};
import * as actualStateEnvironments from "../../state/environments" with { rstest: "importActual" };
import * as actualSettingsLayout from "./settingsLayout" with { rstest: "importActual" };
import { asLocator } from "../../../test/browserActions";

const content = () => (
  <StrictMode>
    <SourceControlWritingSettingsSection />
  </StrictMode>
);

async function setup(options?: {
  providers: ServerProvider[];
  otherProviders?: ServerProvider[];
  settings: Partial<UnifiedSettings>;
}) {
  state.providers = options?.providers ?? [];
  state.otherProviders = options?.otherProviders ?? null;
  state.connected = options !== undefined;
  state.settings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    ...options?.settings,
    providerInstances: Object.fromEntries(
      state.providers.map((provider) => [
        provider.instanceId,
        { driver: provider.driver, enabled: provider.enabled },
      ]),
    ),
  };
  state.styles = [
    {
      ...DEFAULT_UNIFIED_SETTINGS.sourceControlWritingStyle,
      mode: "custom",
      customInstructions: "First environment instructions",
      followChangeRequestTemplates: true,
    },
    {
      ...DEFAULT_UNIFIED_SETTINGS.sourceControlWritingStyle,
      mode: "custom",
      customInstructions: "Second environment instructions",
      followChangeRequestTemplates: false,
    },
  ];
  if (options) state.styles = [state.settings.sourceControlWritingStyle];
  const screen = await render(content());
  state.updateSettings.mockReset().mockImplementation((patch) => {
    const nextSettings = applyServerSettingsPatch(state.settings, patch);
    state.settings = {
      ...state.settings,
      ...nextSettings,
      ...resolveModelPreferences(nextSettings, state.settings),
    };
    state.styles = state.styles.map((style) => ({ ...style, ...patch.sourceControlWritingStyle }));
    void screen.rerender(content());
  });
  return screen;
}

it.each([false, true])(
  "uses a capable provider when enabling a separate review guide model, multiple environments=%s",
  async (multipleEnvironments) => {
    const writerId = ProviderInstanceId.make("muse");
    const reviewId = ProviderInstanceId.make("codex");
    const writer: ServerProvider = {
      instanceId: writerId,
      driver: ProviderDriverKind.make("muse"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      textGenerationOperations: [
        "generateCommitMessage",
        "generatePrContent",
        "generateBranchName",
        "generateThreadTitle",
        "generateKnowledgeCandidates",
        "generateConversationSummary",
      ],
      models: [{ slug: "writer-model", name: "Writer model", isCustom: false, capabilities: {} }],
      slashCommands: [],
      skills: [],
    };
    const reviewer: ServerProvider = {
      ...writer,
      instanceId: reviewId,
      driver: ProviderDriverKind.make("codex"),
      textGenerationOperations: ["generateReviewGuide"],
      models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: {} }],
    };
    await using screen = await setup({
      providers: [
        writer,
        ...(multipleEnvironments
          ? [{ ...reviewer, instanceId: ProviderInstanceId.make("reviewer-only-here") }]
          : []),
        reviewer,
      ],
      ...(multipleEnvironments ? { otherProviders: [writer, reviewer] } : {}),
      settings: {
        textGenerationModelSelection: { instanceId: writerId, model: "writer-model" },
        reviewGuidesEnabled: true,
      },
    });
    const toggle = page.getByRole("switch", { name: "Use a separate review guide model" });
    await expect.element(toggle).toBeEnabled();
    await asLocator(toggle).click();
    await expect.element(toggle).toBeChecked();
    expect(state.settings.reviewGuideModelSelection).toMatchObject({
      instanceId: reviewId,
      model: "gpt-5.4",
    });
    expect(state.settings.textGenerationModelSelection).toEqual({
      instanceId: writerId,
      model: "writer-model",
    });

    await asLocator(toggle).click();
    await expect.element(toggle).not.toBeChecked();
    state.providers = [writer];
    await screen.rerender(content());
    await expect.element(toggle).toBeDisabled();
    expect(state.settings.reviewGuideModelSelection).toBeNull();
  },
);
