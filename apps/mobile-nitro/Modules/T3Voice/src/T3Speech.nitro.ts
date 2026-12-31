import { Android, iOS, type HybridObject } from "nitro-core";

export * from "#nitro/T3Speech";

/** A voice the system engine offers, as apps/mobile's expo-speech lists them. */
export interface SpeechVoice {
  readonly identifier: string;
  readonly name: string;
  /** BCP 47, such as `en-US`. */
  readonly language: string;
  /** `default` or `enhanced` (iOS premium voices count as enhanced). */
  readonly quality: string;
}

export interface SpeechOptions {
  /** BCP 47; the engine's default language when absent. */
  readonly language?: string;
  /** A `SpeechVoice.identifier`; the language's default voice when absent or unknown. */
  readonly voice?: string;
  /** 1 is normal speed, with expo-speech's meaning on each platform. */
  readonly rate: number;
  readonly pitch?: number;
}

/**
 * One utterance's progress. `type` is `start`, `word` (with `charIndex` and `charLength` into the
 * spoken text), `done`, `stopped` (ended or dropped by `stop`) or `error` (`message`).
 */
export interface SpeechEvent {
  readonly utteranceId: string;
  readonly type: string;
  readonly charIndex: number;
  readonly charLength: number;
  readonly message: string;
}

/**
 * Read-aloud through the system engine: AVSpeechSynthesizer on iOS, TextToSpeech on Android. It
 * never changes the audio session, so dictation's recording session is left as it is.
 */
@iOS({ language: "swift", implementation: { className: "HybridT3Speech" } })
@Android({ language: "kotlin", implementation: { className: "HybridT3Speech" } })
export declare class T3Speech extends HybridObject {
  public constructor();

  /** Whether the engine can speak; on Android this waits for it to start. */
  isAvailable(): Promise<boolean>;
  availableVoices(): Promise<SpeechVoice[]>;
  /** Receives every utterance's events; set once, before speaking. */
  setOnEvent(listener: ((event: SpeechEvent) => void) | undefined): void;
  /**
   * Queues `text` after any utterances already speaking or queued, as expo-speech does, and
   * returns its id. Each utterance reports its own events; one the engine cannot take reports
   * `error` for that id instead.
   */
  speak(text: string, options: SpeechOptions): string;
  /** Pauses at the next word. iOS only: false where the engine cannot pause. */
  pause(): boolean;
  resume(): boolean;
  /** Ends the utterance speaking and drops every queued one; each reports `stopped`. */
  stop(): void;
  isSpeaking(): boolean;
}
