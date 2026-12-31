import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { Button } from "../../components/ui/Button";
import { Notice } from "../../components/ui/Notice";
import {
  composerDraftVersions,
  composerDraftVersionsAtom,
} from "../../state/composer-draft-versions";

/**
 * Another version of a composer's draft, as web's draft card offers it: one the draft history kept
 * beside the text shown here. Using it keeps the shown text as a version of its own.
 */
export function DraftVersionNotice(props: { readonly draftKey: string }) {
  const gt = useGT();
  const version = useAtomValue(composerDraftVersionsAtom, (offered) => offered[props.draftKey]);
  if (!version) return null;
  const content = version.content as { readonly text?: unknown };
  const text = typeof content.text === "string" ? content.text.trim() : "";
  // Native storage never refuses a save, so the shown text always stays as a version.
  const use = () => composerDraftVersions()?.showOther(props.draftKey, version.id);
  return (
    <View className="gap-2 px-4 pb-3">
      <Notice
        title={gt`Another version of this draft`}
        message={text.length > 280 ? `${text.slice(0, 280)}…` : text}
        icon="doc.on.doc"
        floating
        onDismiss={() => composerDraftVersions()?.discard(props.draftKey, version.id)}
        dismissLabel={gt`Discard`}
      />
      <Button label={gt`Use this version`} onPress={use} />
    </View>
  );
}
