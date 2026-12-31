import { useAtomValue } from "@effect/atom-react";
import { readAloudButtonAction } from "@t3tools/client-runtime/read-aloud";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { useEffect, useSyncExternalStore } from "react";

import { m, useMessages } from "../../i18n/messages.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { noteReadingThread, readAloudController, warmReadAloud } from "./playback.ts";

/** This device's read-aloud settings. */
export function useReadAloudSettings(): ReadAloudSettings {
  return useAtomValue(preferencesAtom).readAloud;
}

/** The same speaker as web and apps/mobile; Android draws the waveform glyph it has. */
export const READ_ALOUD_ICON = Platform.OS === "android" ? "waveform" : "speaker.wave.2";

/** Shows why reading message `id` failed, where its reading failed. */
export function alertReadAloudError(id: string): void {
  const state = readAloudController.getSnapshot();
  if (state.id === id && state.status === "error")
    alert(m(msg("Could not read aloud")), state.error ?? "");
}

/** apps/mobile's ReadAloudButton: reads a reply aloud, or stops, resumes or cancels its reading. */
export function ReadAloudButton(props: {
  /** The thread the reply is in; its screen shows the player and leaving it stops reading. */
  readonly threadKey: string;
  readonly id: string;
  readonly text: string;
  readonly layout: { readonly width: number; readonly height: number };
  /** The reply's host's `windowsDrivePaths` capability. */
  readonly windowsDrivePaths?: boolean | undefined;
}) {
  const settings = useReadAloudSettings();
  if (settings.provider === "off") return null;
  return <EnabledReadAloudButton {...props} settings={settings} />;
}

function EnabledReadAloudButton(props: {
  readonly threadKey: string;
  readonly id: string;
  readonly text: string;
  readonly layout: { readonly width: number; readonly height: number };
  readonly windowsDrivePaths?: boolean | undefined;
  readonly settings: ReadAloudSettings;
}) {
  const theme = useTheme();
  const t = useMessages();
  const { id, settings } = props;
  const action = useSyncExternalStore(readAloudController.subscribe, () =>
    readAloudButtonAction(readAloudController.getSnapshot(), id),
  );
  // Loading the environment's local model while replies are on screen hides its startup from the first tap.
  useEffect(() => warmReadAloud(settings), [settings]);
  const reading = action !== "read";
  const title =
    action === "cancel"
      ? t(msg("Cancel speech generation"))
      : action === "stop"
        ? t(msg("Stop reading"))
        : action === "resume"
          ? t(msg("Resume reading"))
          : t(msg("Read aloud"));
  return (
    <Pressable
      accessibilityTitle={title}
      layout={{ ...props.layout, alignItems: "center", justifyContent: "center" }}
      onPress={() => {
        if (action === "read") noteReadingThread(props.threadKey);
        void readAloudController
          .toggle(id, props.text, settings, { windowsDrivePaths: props.windowsDrivePaths })
          .then(() => alertReadAloudError(id));
      }}
    >
      <Icon name={READ_ALOUD_ICON} size={13} color={reading ? theme.primary : theme.iconSubtle} />
    </Pressable>
  );
}
