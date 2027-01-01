import { READ_ALOUD_SPEEDS } from "@t3tools/contracts/readAloud";
import { msg } from "gt-i18n";
import { Text } from "nitro-ui-renderer";
import { useEffect, useState, useSyncExternalStore } from "react";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { readPreferences, savePreferences } from "../../state/preferences.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { chooseOption } from "../../ui/uikit.ts";
import { ReadOnlyComposerBar } from "../thread/ReadOnlyComposerBar.tsx";
import { alertReadAloudError, READ_ALOUD_ICON, useReadAloudSettings } from "./ReadAloudButton.tsx";
import {
  playerSetsRate,
  readAloudController,
  readAloudUsesPlayerSpeed,
  readsInThread,
} from "./playback.ts";

const BUTTON = { width: 40, height: 40, alignItems: "center", justifyContent: "center" } as const;

/**
 * apps/mobile's ReadAloudBar: above the composer of the thread whose reply is being read, shows
 * whether speech is being prepared, read or paused, and pauses, resumes, changes speed or stops it.
 */
export function ReadAloudBar(props: { readonly threadKey: string }) {
  const { threadKey } = props;
  const state = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  const shown =
    state.id !== null &&
    state.id !== "preview" &&
    (state.status === "loading" || state.status === "playing" || state.status === "paused") &&
    readsInThread(threadKey);
  return shown ? <Player id={state.id!} status={state.status} /> : null;
}

function Player(props: { readonly id: string; readonly status: "loading" | "playing" | "paused" }) {
  const theme = useTheme();
  const m = useMessages();
  const speedFormat = new Intl.NumberFormat(useFormattingLocale());
  const settings = useReadAloudSettings();
  const { id, status } = props;
  // Speed is changed by making speech again; voices sped up by the player play at 1× here.
  const settingsKey = JSON.stringify(settings);
  const [playerSpeed, setPlayerSpeed] = useState<{ key: string; usesPlayer: boolean } | null>(null);
  const fixedSpeed =
    settings.provider !== "system" &&
    !playerSetsRate() &&
    (playerSpeed?.key === settingsKey ? playerSpeed.usesPlayer : true);
  // Asks the environment whether its voice applies speed itself.
  useEffect(() => {
    if (settings.provider === "system" || playerSetsRate()) return;
    const abort = new AbortController();
    readAloudUsesPlayerSpeed(settings, abort.signal).then(
      (usesPlayer) => {
        if (!abort.signal.aborted) setPlayerSpeed({ key: settingsKey, usesPlayer });
      },
      () => {},
    );
    return () => abort.abort();
  }, [settings, settingsKey]);
  const speedLabel = m(msg`${{ speed: speedFormat.format(settings.speed) }}×`);
  const chooseSpeed = async () => {
    const index = await chooseOption(
      m(msg("Playback speed")),
      READ_ALOUD_SPEEDS.map((speed) => ({
        title: m(msg`${{ speed: speedFormat.format(speed) }}×`),
        selected: speed === settings.speed,
      })),
    );
    const speed = READ_ALOUD_SPEEDS[index];
    if (speed === undefined || speed === settings.speed) return;
    void savePreferences({ readAloud: { ...readPreferences().readAloud, speed } });
    void readAloudController.setSpeed(speed)?.then(() => alertReadAloudError(id));
  };
  return (
    <ReadOnlyComposerBar>
      <Icon name={READ_ALOUD_ICON} size={15} color={theme.secondary} />
      <Text
        fontSize={14}
        fontWeight="medium"
        color={theme.foreground}
        numberOfLines={1}
        layout={{ flex: 1, minWidth: 0 }}
      >
        {status === "loading"
          ? m(msg("Preparing to read"))
          : status === "paused"
            ? m(msg("Paused"))
            : m(msg("Reading aloud"))}
      </Text>
      {fixedSpeed ? null : (
        <Pressable
          accessibilityTitle={m(
            msg`Playback speed: ${{ speed: speedFormat.format(settings.speed) }}×`,
          )}
          layout={{ height: 40, paddingLeft: 8, paddingRight: 8, justifyContent: "center" }}
          onPress={() => void chooseSpeed()}
        >
          <Text fontSize={14} fontWeight="medium" color={theme.secondary}>
            {speedLabel}
          </Text>
        </Pressable>
      )}
      {status === "loading" ? null : (
        <Pressable
          accessibilityTitle={
            status === "playing" ? m(msg("Pause reading")) : m(msg("Resume reading"))
          }
          layout={BUTTON}
          onPress={() => {
            if (status === "playing") readAloudController.pause();
            else void readAloudController.resume().then(() => alertReadAloudError(id));
          }}
        >
          <Icon
            name={status === "playing" ? "pause" : "play.fill"}
            size={15}
            color={theme.foreground}
          />
        </Pressable>
      )}
      <Pressable
        accessibilityTitle={m(msg("Stop reading"))}
        layout={BUTTON}
        onPress={readAloudController.stop}
      >
        <Icon name="stop.fill" size={15} color={theme.foreground} />
      </Pressable>
    </ReadOnlyComposerBar>
  );
}
