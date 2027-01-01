import * as voiceModule from "app-t3voice";

/** A voice this device can speak with: T3Speech's `SpeechVoice`. */
export interface SystemSpeechVoice {
  readonly identifier: string;
  readonly name: string;
  /** BCP 47. */
  readonly language: string;
  readonly quality: string;
}

/** What T3Speech reports for an utterance; `type` is start, word, done, stopped or error. */
interface SystemSpeechEvent {
  readonly utteranceId: string;
  readonly type: string;
  readonly charIndex: number;
  readonly charLength: number;
  readonly message: string;
}

/** app-t3voice's T3Speech: the platform speech engine, which queues what it is given. */
interface SystemSpeechEngine {
  isAvailable(): Promise<boolean>;
  availableVoices(): Promise<SystemSpeechVoice[]>;
  setOnEvent(listener: ((event: SystemSpeechEvent) => void) | undefined): void;
  speak(
    text: string,
    options: { language?: string; voice?: string; rate: number; pitch?: number },
  ): string;
  pause(): boolean;
  resume(): boolean;
  stop(): void;
}

type SystemSpeechEngineClass = new () => SystemSpeechEngine;

export type SystemSpeechHandlers = {
  readonly onWord: (charIndex: number) => void;
  readonly onDone: () => void;
  readonly onError: (error: Error) => void;
};

/**
 * The device's speech engine, or null in a build without it. Looked up at run time so this app
 * builds before and after app-t3voice gains T3Speech.
 */
function engineClass(): SystemSpeechEngineClass | null {
  const exported = (voiceModule as Record<string, unknown>)["T3Speech"];
  return typeof exported === "function" ? (exported as SystemSpeechEngineClass) : null;
}

let engine: SystemSpeechEngine | null | undefined;
const handlers = new Map<string, SystemSpeechHandlers>();

function sharedEngine(): SystemSpeechEngine | null {
  if (engine !== undefined) return engine;
  const Engine = engineClass();
  try {
    engine = Engine === null ? null : new Engine();
  } catch {
    engine = null;
  }
  // One listener for every utterance, which reports to the piece that queued it.
  engine?.setOnEvent((event) => {
    const piece = handlers.get(event.utteranceId);
    if (!piece) return;
    if (event.type === "word") piece.onWord(event.charIndex);
    else if (event.type === "done") {
      handlers.delete(event.utteranceId);
      piece.onDone();
    } else if (event.type === "error") {
      handlers.delete(event.utteranceId);
      piece.onError(new Error(event.message || "The device could not read this aloud."));
    } else if (event.type === "stopped") handlers.delete(event.utteranceId);
  });
  return engine;
}

let available: Promise<boolean> | undefined;

/** Whether this build and device can speak with system voices. Asked once. */
export function systemSpeechAvailable(): Promise<boolean> {
  available ??= (async () => {
    const current = sharedEngine();
    if (current === null) return false;
    try {
      return await current.isAvailable();
    } catch {
      return false;
    }
  })();
  return available;
}

/** The device's voices, or none where it cannot speak. */
export async function systemSpeechVoices(): Promise<ReadonlyArray<SystemSpeechVoice>> {
  if (!(await systemSpeechAvailable())) return [];
  try {
    return (await sharedEngine()?.availableVoices()) ?? [];
  } catch {
    return [];
  }
}

/** Queues `text` behind what is already speaking and reports back on it. */
export function speakSystemPiece(
  text: string,
  options: { readonly language?: string; readonly voice?: string; readonly rate: number },
  piece: SystemSpeechHandlers,
): void {
  const current = sharedEngine();
  if (current === null) {
    piece.onError(new Error("This device has no speech engine."));
    return;
  }
  try {
    handlers.set(current.speak(text, { ...options }), piece);
  } catch (cause) {
    piece.onError(cause instanceof Error ? cause : new Error(String(cause)));
  }
}

/** Pauses speech; false where the engine cannot pause, as on Android. */
export function pauseSystemSpeech(): boolean {
  return sharedEngine()?.pause() ?? false;
}

export function resumeSystemSpeech(): boolean {
  return sharedEngine()?.resume() ?? false;
}

/** Silences the engine and drops what it still has queued. */
export function stopSystemSpeech(): void {
  handlers.clear();
  sharedEngine()?.stop();
}
