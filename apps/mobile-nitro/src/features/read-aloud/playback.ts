import {
  appleSystemSpeechRate,
  createEnvironmentReadAloud,
  createReadAloudController,
  createSystemSpeech,
  type PlaybackClock,
  readySystemVoice,
  type SpeechPlayback,
} from "@t3tools/client-runtime/read-aloud";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";

import { m } from "../../i18n/messages.ts";
import { currentAppState, onAppStateChange } from "../../platform/deviceSignals.ts";
import { platformFetch } from "../../platform/globals.ts";
import { randomUUID, t3Platform } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession } from "../../state/server.ts";
import { runSpeech } from "../../state/voice.ts";
import { type AudioPlayerStatus, createAudioPlayer } from "../../ui/AudioPlayer.ts";
import {
  pauseSystemSpeech,
  resumeSystemSpeech,
  speakSystemPiece,
  stopSystemSpeech,
  systemSpeechAvailable,
  systemSpeechVoices,
} from "./systemSpeech.ts";

/**
 * Nitro has no background audio session for speech yet, so reading pauses when the app leaves the
 * foreground, whatever `backgroundPlayback` says, and stays paused until the user resumes.
 */
function pausesInBackground(): boolean {
  if (currentAppState() === "background") {
    readAloudController.pause();
    return true;
  }
  return false;
}

function watchForeground(): () => void {
  return onAppStateChange((state) => {
    if (state === "background") readAloudController.pause();
  });
}

function systemPlayback(text: string, settings: ReadAloudSettings): SpeechPlayback {
  const speech = createSystemSpeech({
    text,
    voice: JSON.stringify([settings.voice, settings.language]),
    speakPiece: (piece, events) =>
      speakSystemPiece(
        piece,
        {
          ...(settings.voice ? { voice: settings.voice } : {}),
          ...(settings.language !== "auto" ? { language: settings.language } : {}),
          rate: Platform.OS === "ios" ? appleSystemSpeechRate(settings.speed) : settings.speed,
        },
        events,
      ),
  });
  let started = false;
  const stopWatching = watchForeground();
  return {
    play: async () => {
      if (pausesInBackground()) return;
      // iOS resumes where it paused; Android cannot pause, so it speaks again from the last word.
      if (started && resumeSystemSpeech()) return;
      started = true;
      speech.speak();
    },
    pause: () => {
      if (pauseSystemSpeech()) return;
      speech.interrupt();
      stopSystemSpeech();
    },
    stop: () => {
      stopWatching();
      speech.interrupt();
      stopSystemSpeech();
      speech.finish();
    },
    finished: speech.finished,
    position: speech.position,
    words: speech.words,
  };
}

const connection = (environmentId: EnvironmentId) =>
  Option.getOrNull(
    appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
  );
const environmentReadAloud = createEnvironmentReadAloud({ connection, run: runSpeech });

export const warmReadAloud = environmentReadAloud.warm;

type Player = ReturnType<typeof createAudioPlayer>;
type RatePlayer = Player & { setRate?: (rate: number) => void };

/** The player's `setRate`, which builds before T3UIKit gained it lack. */
function rateSetter(player: Player): ((rate: number) => void) | null {
  const setRate = (player as RatePlayer).setRate;
  return typeof setRate === "function" ? (rate) => setRate.call(player, rate) : null;
}

let ratesKnown: boolean | undefined;

/** Whether this build's player can play faster or slower than 1×. Asked of one player, once. */
export function playerSetsRate(): boolean {
  if (ratesKnown !== undefined) return ratesKnown;
  const probe = createAudioPlayer();
  ratesKnown = rateSetter(probe) !== null;
  probe.release();
  return ratesKnown;
}

/**
 * Whether these settings' voice leaves speed to the player, which plays at 1× in a build whose
 * player cannot change rate; Settings says so then.
 */
export const readAloudUsesPlayerSpeed = environmentReadAloud.usesPlayerSpeed;

/** The whole speech as a cache file, once the environment has finished making it. */
async function downloadSpeech(url: string, signal: AbortSignal) {
  const directory = `read-aloud/${randomUUID()}`;
  const remove = () =>
    void t3Platform()
      .removeCacheFiles(directory)
      .catch(() => undefined);
  try {
    const response = await platformFetch(url, { signal });
    if (!response.ok) throw new Error(m(msg("Could not play the generated speech.")));
    await t3Platform().writeCacheFileBytes(
      `${directory}/download.mp3`,
      await response.arrayBuffer(),
    );
    signal.throwIfAborted();
    const uri = await t3Platform().copyCacheFile(
      `${directory}/download.mp3`,
      `${directory}/speech.mp3`,
    );
    return { uri, remove };
  } catch (error) {
    remove();
    throw error;
  }
}

function environmentPlayback(
  speech: Awaited<ReturnType<typeof environmentReadAloud.start>>,
  speed: number,
  file: { readonly uri: string; readonly remove: () => void } | null,
): SpeechPlayback {
  const player = createAudioPlayer();
  const setRate = rateSetter(player);
  // Without a rate, the player reads at 1×; Settings and the bar offer no other speed then.
  let rate = setRate === null ? 1 : speech.rate(speed);
  if (rate !== 1) setRate?.(rate);
  let status: AudioPlayerStatus | null = null;
  // Where in the speech the player's audio starts: Android opens the stream again to seek.
  let opensAt = 0;
  // Asked to play before the stream loaded; Android ignores play() until then.
  let wantsPlay = false;
  let timed: ReturnType<typeof speech.timedWords> | null = null;
  const clock = (): PlaybackClock => ({
    seconds: opensAt + (status?.currentTime ?? 0),
    rate,
    playing: status?.playing === true,
  });
  const timedWords = () => (timed ??= speech.timedWords(clock, true));
  const finished = Promise.withResolvers<void>();
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    finished.resolve();
  };
  player.setOnStatus((next) => {
    const loadedNow = next.isLoaded && status?.isLoaded !== true;
    status = next;
    timed?.refresh();
    if (next.didJustFinish) finish();
    else if (next.error) {
      if (!done) {
        done = true;
        finished.reject(new Error(m(msg("Could not play the generated speech."))));
      }
    } else if (loadedNow && wantsPlay) player.play();
  });
  player.load(file?.uri ?? speech.url);
  const stopWatching = watchForeground();
  return {
    play: async () => {
      if (pausesInBackground()) return;
      wantsPlay = true;
      player.play();
    },
    pause: () => {
      wantsPlay = false;
      player.pause();
    },
    stop: () => {
      wantsPlay = false;
      stopWatching();
      timed?.stop();
      player.setOnStatus(undefined);
      player.pause();
      player.release();
      file?.remove();
      finish();
    },
    finished: finished.promise,
    words: (listener) => timedWords().subscribe(listener),
    seek: (at) => {
      const seconds = timed?.secondsAt(at);
      if (seconds === undefined) return false;
      if (Platform.OS === "android") {
        // MediaPlayer cannot seek a stream of unknown length; the environment opens it there.
        opensAt = seconds;
        status = null;
        player.load(speech.urlAt(seconds));
      } else player.seek(seconds);
      timed?.refresh();
      return true;
    },
    // An iOS stream ignores a new rate, so there the controller reads on from the current word.
    ...(setRate === null || (Platform.OS === "ios" && file === null)
      ? {}
      : {
          setSpeed: (next: number) => {
            rate = speech.rate(next);
            setRate(rate);
            timed?.refresh();
          },
        }),
    levels: (listener) => timedWords().followLevels(listener),
  };
}

export const readAloudController = createReadAloudController(
  async (text, settings, signal, from) => {
    if (settings.provider === "system") {
      const voice = await readySystemVoice(settings.voice, {
        available: systemSpeechAvailable,
        voices: systemSpeechVoices,
      });
      signal.throwIfAborted();
      if (voice === null) throw new Error("This device has no speech engine.");
      return systemPlayback(text, { ...settings, voice });
    }
    const speech = await environmentReadAloud.start(text, settings, signal, from);
    signal.throwIfAborted();
    const rate = speech.rate(settings.speed);
    // AVPlayer plays a stream of unknown length only at 1×, so iOS plays other rates from a file.
    const file =
      Platform.OS === "ios" && rate !== 1 && playerSetsRate()
        ? await downloadSpeech(speech.url, signal)
        : null;
    if (file && signal.aborted) file.remove();
    signal.throwIfAborted();
    return environmentPlayback(speech, settings.speed, file);
  },
  async () => m,
  undefined,
  {
    // A file waits for its whole speech, so iOS prepares short pieces one ahead.
    bufferedChunkSize: async (settings, signal) =>
      Platform.OS === "ios" &&
      playerSetsRate() &&
      (await environmentReadAloud.usesPlayerSpeed(settings, signal))
        ? 200
        : undefined,
  },
);

// The thread whose reply is being read, so only its screen shows the player and leaving it stops.
let readingThread: string | null = null;

/** Notes that a reply of thread `threadKey` is being read from now on. */
export function noteReadingThread(threadKey: string): void {
  readingThread = threadKey;
}

/** Whether the reading in progress, if any, was started in thread `threadKey`. */
export function readsInThread(threadKey: string): boolean {
  return readingThread === threadKey;
}

/** Stops reading when thread `threadKey` started it, as leaving that thread does. */
export function stopReadingInThread(threadKey: string): void {
  if (readingThread !== threadKey) return;
  readingThread = null;
  if (readAloudController.getSnapshot().id !== "preview") readAloudController.stop();
}
