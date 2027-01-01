import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import {
  composerDraftVersions,
  composerDraftVersionsAtom,
} from "../../state/composerDraftVersions.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

/**
 * Another version of a composer's draft, as web's draft card and apps/mobile's notice offer it: one
 * the draft history kept beside the text shown here. Using it keeps the shown text as a version.
 */
export function DraftVersionNotice(props: { readonly draftKey: string }) {
  const theme = useTheme();
  const m = useMessages();
  const version = useAtomValue(composerDraftVersionsAtom, (offered) => offered[props.draftKey]);
  if (!version) return null;
  const content = version.content as { readonly text?: unknown };
  const text = typeof content.text === "string" ? content.text.trim() : "";
  // Native storage never refuses a save, so the shown text always stays as a version.
  const use = () => composerDraftVersions()?.showOther(props.draftKey, version.id);
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 16 }}>
      <Icon name="doc.on.doc" size={12} color={theme.muted} />
      <View layout={{ flex: 1, gap: 2, paddingTop: 4, paddingBottom: 4 }}>
        <Text fontSize={12} color={theme.muted}>
          {m(msg("Another version of this draft"))}
        </Text>
        {text ? (
          <Text fontSize={11} color={theme.tertiary} numberOfLines={2}>
            {text}
          </Text>
        ) : null}
      </View>
      <Pressable
        onPress={use}
        accessibilityTitle={m(msg("Use this version"))}
        layout={{ height: 32, paddingLeft: 8, paddingRight: 8, justifyContent: "center" }}
      >
        <Text fontSize={12} fontWeight="medium" color={theme.primaryText}>
          {m(msg("Use this version"))}
        </Text>
      </Pressable>
      <Pressable
        onPress={() => composerDraftVersions()?.discard(props.draftKey, version.id)}
        accessibilityTitle={m(msg("Discard"))}
        layout={{ width: 32, height: 32, justifyContent: "center", alignItems: "center" }}
      >
        <Icon name="xmark" size={11} color={theme.secondary} />
      </Pressable>
    </View>
  );
}
