import { AppState, type AppStateStatus } from "react-native";
import { afterEach, describe, expect, it, rs } from "@rstest/core";

import {
  createAppUpdateDeferral,
  installAppUpdateChecks,
  runAppUpdateCheck,
  type AppUpdateCheckState,
  type AppUpdateClient,
  type AppUpdateEnvironment,
} from "./app-updates";
import { appAtomRegistry } from "../../state/atom-registry";
import { voiceInputAtom } from "../voice-input/VoiceInputProvider";
import { createVoiceInputTarget } from "../voice-input/voiceInputSession";

const voice = rs.hoisted(() => ({
  attempt: Promise.withResolvers<PromiseWithResolvers<string>>(),
}));

rs.mock("../../native/voiceTranscription", () => ({ getLocalVoiceTranscriber: rs.fn() }));
rs.mock("../../native/voiceRecorder", () => ({ createVoiceRecorder: rs.fn() }));
const { Atom, AsyncResult } = await rs.hoisted(() => import("effect/reactivity"));
rs.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: Atom.make(AsyncResult.success({})),
  saveMobilePreferences: {},
}));
rs.mock("../voice-input/voiceDestination", () => ({
  cloudVoiceKeysAtom: rs.fn(),
  disconnectedVoiceDestinationAtom: Atom.make(null),
  voiceGrantAtom: Atom.make(null),
  voiceSpeechStatusAtom: rs.fn(),
  voiceRouteAtom: Atom.make({
    transcriber: {
      prepare: async () => ({
        locale: "en-US",
        transcribe: () => {
          const transcription = Promise.withResolvers<string>();
          voice.attempt.resolve(transcription);
          return transcription.promise;
        },
      }),
    },
  }),
}));
rs.mock("../showcase/nativeShowcaseScene", () => ({ getNativeShowcaseScene: () => null }));
rs.mock("../../lib/audioSession", () => ({
  acquireAudioSession: () => ({}),
  activateAudioSession: async () => true,
  releaseAudioSession: async () => {},
}));
rs.mock("expo-audio", () => ({
  AudioModule: {
    AudioRecorder: class {
      uri = "file:///voice.m4a";
      addListener = () => ({ remove: () => {} });
      prepareToRecordAsync = async () => {};
      record = () => {};
      stop = async () => {};
      release = () => {};
      getStatus = () => ({ isRecording: false, durationMillis: 0 });
      getAvailableInputs = () => [];
    },
  },
  RecordingPresets: { HIGH_QUALITY: {} },
  requestRecordingPermissionsAsync: async () => ({ granted: true, canAskAgain: true }),
}));
rs.mock("expo-file-system", () => ({
  File: class {
    delete() {}
  },
}));
rs.mock("expo-keep-awake", () => ({
  activateKeepAwakeAsync: async () => {},
  deactivateKeepAwake: async () => {},
}));
rs.mock("react-native-reanimated", () => ({
  makeMutable: (value: unknown) => ({ value, set: () => {} }),
}));
rs.mock("../../state/use-composer-drafts", () => ({ flushComposerDrafts: async () => {} }));
rs.mock("../../state/thread-outbox", () => ({ flushThreadOutbox: async () => {} }));

rs.mock("expo-updates", () => ({
  isEnabled: true,
  checkForUpdateAsync: rs.fn(),
  fetchUpdateAsync: rs.fn(),
  reloadAsync: rs.fn(),
}));

rs.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: rs.fn(() => ({ remove: rs.fn() })),
  },
  Platform: { OS: "ios" },
}));

function makeUpdateClient(overrides: Partial<AppUpdateClient> = {}): AppUpdateClient {
  return {
    isEnabled: true,
    checkForUpdateAsync: rs.fn(async () => ({
      isAvailable: false,
      isRollBackToEmbedded: false,
    })),
    fetchUpdateAsync: rs.fn(async () => ({
      isNew: true,
      isRollBackToEmbedded: false,
    })),
    reloadAsync: rs.fn(async () => {}),
    ...overrides,
  };
}

function makeUpdateEnvironment(overrides: Partial<AppUpdateEnvironment> = {}): {
  readonly backgroundCallbacks: Array<() => void>;
  readonly environment: AppUpdateEnvironment;
  readonly foregroundStayCallbacks: Array<() => void>;
} {
  const backgroundCallbacks: Array<() => void> = [];
  const foregroundStayCallbacks: Array<() => void> = [];
  return {
    backgroundCallbacks,
    foregroundStayCallbacks,
    environment: {
      confirmInstallNow: rs.fn(async () => true),
      flushPendingWrites: rs.fn(async () => {}),
      hasUnsavedDictation: rs.fn(async () => false),
      isSafeToRestartInBackground: rs.fn(async () => true),
      onNextBackground: rs.fn((apply: () => void, _includeCurrent: boolean) => {
        backgroundCallbacks.push(apply);
      }),
      onForegroundStay: rs.fn((apply: () => void) => {
        foregroundStayCallbacks.push(apply);
      }),
      ...overrides,
    },
  };
}

function makeAvailableUpdateClient(overrides: Partial<AppUpdateClient> = {}): AppUpdateClient {
  return makeUpdateClient({
    checkForUpdateAsync: rs.fn(async () => ({
      isAvailable: true,
      isRollBackToEmbedded: false,
    })),
    ...overrides,
  });
}

describe("runAppUpdateCheck", () => {
  it("flushes pending writes before restarting", async () => {
    const client = makeAvailableUpdateClient();
    const { environment } = makeUpdateEnvironment();

    await runAppUpdateCheck({
      applyMode: "immediate",
      client,
      deferral: createAppUpdateDeferral(),
      environment,
    });

    const flushOrder = rs.mocked(environment.flushPendingWrites).mock.invocationCallOrder[0]!;
    const reloadOrder = rs.mocked(client.reloadAsync).mock.invocationCallOrder[0]!;
    expect(flushOrder).toBeLessThan(reloadOrder);
  });

  it("restarts into an already-downloaded update when the user asks to install", async () => {
    const client = makeUpdateClient();
    const { environment } = makeUpdateEnvironment();
    const deferral = createAppUpdateDeferral();
    deferral.pendingInstall = true;

    await runAppUpdateCheck({ applyMode: "immediate", client, deferral, environment });

    expect(client.checkForUpdateAsync).not.toHaveBeenCalled();
    expect(client.reloadAsync).toHaveBeenCalledOnce();
  });

  it("restarts into the embedded bundle for a rollback directive", async () => {
    const client = makeUpdateClient({
      checkForUpdateAsync: rs.fn(async () => ({
        isAvailable: false,
        isRollBackToEmbedded: true,
      })),
      fetchUpdateAsync: rs.fn(async () => ({
        isNew: false,
        isRollBackToEmbedded: true,
      })),
    });
    const { environment } = makeUpdateEnvironment();

    await runAppUpdateCheck({ client, deferral: createAppUpdateDeferral(), environment });

    expect(client.fetchUpdateAsync).toHaveBeenCalledOnce();
    expect(environment.confirmInstallNow).not.toHaveBeenCalled();
    expect(client.reloadAsync).toHaveBeenCalledOnce();
  });

  it.each([
    { name: "dictation is saved", check: async () => true },
    {
      name: "the dictation check works again",
      check: async () => {
        throw new Error("unavailable");
      },
    },
  ])("holds a rollback until $name", async ({ check }) => {
    const rollback = { isAvailable: false, isNew: false, isRollBackToEmbedded: true };
    const reloaded = Promise.withResolvers<void>();
    const client = makeUpdateClient({
      checkForUpdateAsync: rs.fn(async () => rollback),
      fetchUpdateAsync: rs.fn(async () => rollback),
      reloadAsync: rs.fn(async () => reloaded.resolve()),
    });
    const { backgroundCallbacks, environment } = makeUpdateEnvironment({
      hasUnsavedDictation: rs.fn(async () => false).mockImplementationOnce(check),
    });

    await runAppUpdateCheck({ client, deferral: createAppUpdateDeferral(), environment });
    expect(client.reloadAsync).not.toHaveBeenCalled();

    backgroundCallbacks[0]!();
    await reloaded.promise;
    expect(client.reloadAsync).toHaveBeenCalledOnce();
  });

  it("coalesces overlapping launch and manual checks", async () => {
    let resolveCheck!: (result: {
      readonly isAvailable: boolean;
      readonly isRollBackToEmbedded: boolean;
    }) => void;
    const checkResult = new Promise<{
      readonly isAvailable: boolean;
      readonly isRollBackToEmbedded: boolean;
    }>((resolve) => {
      resolveCheck = resolve;
    });
    const client = makeUpdateClient({
      checkForUpdateAsync: rs.fn(() => checkResult),
    });
    const manualStates: AppUpdateCheckState[] = [];

    const launchCheck = runAppUpdateCheck({ client });
    const manualCheck = runAppUpdateCheck({
      client,
      onStateChange: (state) => manualStates.push(state),
    });

    expect(client.checkForUpdateAsync).toHaveBeenCalledOnce();
    expect(manualStates).toEqual(["checking"]);

    resolveCheck({
      isAvailable: false,
      isRollBackToEmbedded: false,
    });
    await Promise.all([launchCheck, manualCheck]);

    expect(manualStates).toEqual(["checking", "current"]);

    await runAppUpdateCheck({ client });
    expect(client.checkForUpdateAsync).toHaveBeenCalledTimes(2);
  });
});

describe("installAppUpdateChecks", () => {
  it("checks once at launch and stops listening for foregrounds when disposed", () => {
    const remove = rs.fn();
    rs.mocked(AppState.addEventListener).mockReturnValueOnce({ remove });
    const client = makeUpdateClient();

    const dispose = installAppUpdateChecks(client);
    expect(client.checkForUpdateAsync).toHaveBeenCalledOnce();
    dispose();

    expect(remove).toHaveBeenCalledOnce();
  });
});

describe("a downloaded update and dictation", () => {
  afterEach(() => {
    AppState.currentState = "active";
    rs.mocked(AppState.addEventListener).mockReset();
  });

  it.each([
    { name: "while transcribing", failFirst: false },
    { name: "with a failed recording kept for Retry", failFirst: true },
  ])("keeps the transcript when the app is left $name", async ({ failFirst }) => {
    voice.attempt = Promise.withResolvers();
    const reloaded = Promise.withResolvers<void>();
    let listenerAdded = Promise.withResolvers<void>();
    const listeners = new Set<(state: AppStateStatus) => void>();
    rs.mocked(AppState.addEventListener).mockImplementation((_type, listener) => {
      listeners.add(listener as (state: AppStateStatus) => void);
      listenerAdded.resolve();
      return { remove: () => listeners.delete(listener as (state: AppStateStatus) => void) };
    });
    const moveTo = (state: AppStateStatus) => {
      AppState.currentState = state;
      for (const listener of Array.from(listeners)) listener(state);
    };
    let draft = "Check";
    const draftsAtReload: string[] = [];
    const client = makeAvailableUpdateClient({
      reloadAsync: rs.fn(async () => {
        draftsAtReload.push(draft);
        reloaded.resolve();
      }),
    });
    await runAppUpdateCheck({ client, deferral: createAppUpdateDeferral() });

    const { session } = appAtomRegistry.get(voiceInputAtom);
    await session.start(
      createVoiceInputTarget(
        "thread",
        () => draft,
        (text) => (draft = text),
        { start: 5, end: 5 },
      ),
    );
    let stopped = session.controller.stop();
    let transcription = await voice.attempt.promise;
    if (failFirst) {
      transcription.reject(new Error("offline"));
      await stopped;
    }

    listenerAdded = Promise.withResolvers();
    moveTo("background");
    // A postponed update listens for the next background.
    await Promise.race([listenerAdded.promise, reloaded.promise]);
    if (failFirst) {
      moveTo("active");
      voice.attempt = Promise.withResolvers();
      stopped = session.retry();
      transcription = await voice.attempt.promise;
    }
    transcription.resolve("the schedule");
    await stopped;
    moveTo("active");
    moveTo("background");

    await reloaded.promise;
    expect(draftsAtReload).toEqual(["Check the schedule"]);
  });
});
