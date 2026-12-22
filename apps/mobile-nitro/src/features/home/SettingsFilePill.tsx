import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  createSettingsFileNoticesAtom,
  type HiddenSettingsFileNotices,
  hideSettingsFileNotice,
  type SettingsFileNotice,
  settingsFileNoticeText,
  visibleSettingsFileNotices,
} from "@t3tools/client-runtime/settings-file-notice";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { useTheme } from "../../ui/theme.ts";
import { HideOption, useWarningPillClearance, WarningPill } from "./WarningPill.tsx";

const noticesAtom = createSettingsFileNoticesAtom({
  serverConfigsAtom: environmentServerConfigsAtom,
  presentationsAtom: environmentPresentations.presentationsAtom,
});
/** Kept for this launch only, so the next one says again why settings look reset. */
const hiddenAtom = Atom.make<HiddenSettingsFileNotices>({}).pipe(Atom.keepAlive);

export function useSettingsFileNotice(): SettingsFileNotice | undefined {
  return visibleSettingsFileNotices(useAtomValue(noticesAtom), useAtomValue(hiddenAtom))[0];
}

/** apps/mobile's SettingsFilePill: says that a machine rejected its settings file. */
export function SettingsFilePill(props: {
  readonly notice: SettingsFileNotice;
  readonly onClearanceChange: (clearance: number) => void;
}) {
  const { notice } = props;
  const m = useMessages();
  const theme = useTheme();
  const setHidden = useAtomSet(hiddenAtom);
  const [expanded, setExpanded] = useState(false);
  useWarningPillClearance(true, props.onClearanceChange);
  const { title, description } = settingsFileNoticeText(notice, m);
  return (
    <WarningPill title={title} expanded={expanded} onExpandedChange={setExpanded}>
      <Text fontSize={13} color={theme.muted} layout={{ paddingTop: 8 }}>
        {description}
      </Text>
      <View layout={{ flexDirection: "row" }}>
        <HideOption
          label={m(msg("Dismiss"))}
          onPress={() => {
            setExpanded(false);
            setHidden((hidden) => hideSettingsFileNotice(hidden, notice));
          }}
        />
      </View>
    </WarningPill>
  );
}
