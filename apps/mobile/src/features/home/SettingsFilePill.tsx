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
import { useMessages } from "gt-react-native";
import { useState } from "react";

import { AppText } from "../../components/ui/AppText";
import { Toast } from "../../components/ui/Toast";
import { environmentPresentations } from "../../state/presentation";
import { environmentServerConfigsAtom } from "../../state/server";

const noticesAtom = createSettingsFileNoticesAtom({
  serverConfigsAtom: environmentServerConfigsAtom,
  presentationsAtom: environmentPresentations.presentationsAtom,
});
/** Kept for this launch only, so the next one says again why settings look reset. */
const hiddenAtom = Atom.make<HiddenSettingsFileNotices>({}).pipe(Atom.keepAlive);

export function useSettingsFileNotice(): SettingsFileNotice | undefined {
  return visibleSettingsFileNotices(useAtomValue(noticesAtom), useAtomValue(hiddenAtom))[0];
}

/** Says that a machine rejected its settings file. Swiping it away hides it until that changes. */
export function SettingsFilePill(props: {
  readonly notice: SettingsFileNotice;
  readonly onCollapsedHeightChange: (height: number) => void;
}) {
  const { notice } = props;
  const m = useMessages();
  const setHidden = useAtomSet(hiddenAtom);
  const [expanded, setExpanded] = useState(false);
  const { title, description } = settingsFileNoticeText(notice, m);
  return (
    <Toast
      key={`${notice.environmentId}:${notice.issue.since}`}
      message={title}
      tone="warning"
      singleLine
      dismissMode="swipe"
      onDismiss={() => setHidden((hidden) => hideSettingsFileNotice(hidden, notice))}
      expanded={expanded}
      onExpandedChange={setExpanded}
      onCollapsedHeightChange={props.onCollapsedHeightChange}
    >
      <AppText textRole="footnote" className="text-foreground-muted">
        {description}
      </AppText>
    </Toast>
  );
}
