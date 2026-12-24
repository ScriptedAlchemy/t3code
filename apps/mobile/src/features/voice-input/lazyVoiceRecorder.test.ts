import { describe, expect, it, rs } from "@rstest/core";

import { createLazyVoiceRecorder, type VoiceRecordingInput } from "./lazyVoiceRecorder";

type Status = { readonly isFinished: boolean };
type State = { readonly isRecording: boolean };

function createNativeRecorder(uri: string) {
  const listeners = new Set<(status: Status) => void>();
  // Like expo-audio on Android, preparing again requires a stop in between.
  let isPrepared = false;
  return {
    uri: null as string | null,
    prepared: uri,
    prepareToRecordAsync: rs.fn(async function (this: { uri: string | null; prepared: string }) {
      if (isPrepared) throw new Error("Recorder is already prepared");
      isPrepared = true;
      this.uri = this.prepared;
    }),
    record: rs.fn(),
    stop: rs.fn(async (): Promise<void> => {
      isPrepared = false;
    }),
    getStatus: rs.fn((): State => ({ isRecording: true })),
    addListener: rs.fn((_event: "recordingStatusUpdate", listener: (status: Status) => void) => {
      listeners.add(listener);
      return { remove: () => listeners.delete(listener) };
    }),
    getAvailableInputs: rs.fn((): ReadonlyArray<VoiceRecordingInput> => [
      { uid: "car", name: "CarPlay", type: "CarAudio" },
      { uid: "built-in", name: "iPhone Microphone", type: "MicrophoneBuiltIn" },
    ]),
    setInput: rs.fn((_uid: string): void | Promise<void> => undefined),
    cancelInputSelection: rs.fn((): void => undefined),
    release: rs.fn(),
    emit: (status: Status) => listeners.forEach((listener) => listener(status)),
  };
}

describe("createLazyVoiceRecorder", () => {
  it("switches between local live capture and an encoded file only for the next recording", async () => {
    let destination: "local" | "environment" = "local";
    const local = createNativeRecorder("file:///local.pcm");
    const nextLocal = createNativeRecorder("file:///next-local.pcm");
    const encoded = createNativeRecorder("file:///environment.m4a");
    const localRecorders = [local, nextLocal];
    const recorder = createLazyVoiceRecorder({
      getDestination: () => destination,
      create: (mode) => (mode === "local" ? localRecorders.shift()! : encoded),
      onStatus: () => {},
    });
    await recorder.prepareToRecordAsync();
    destination = "environment";
    expect(recorder.uri).toBe(local.prepared);
    await recorder.stop();
    await recorder.prepareToRecordAsync();
    expect(recorder.uri).toBe(encoded.prepared);
    expect(local.release).toHaveBeenCalledOnce();
    destination = "local";
    await recorder.stop();
    await recorder.prepareToRecordAsync();
    expect(recorder.uri).toBe(nextLocal.prepared);
    expect(encoded.release).toHaveBeenCalledOnce();
    recorder.release();
  });
});
