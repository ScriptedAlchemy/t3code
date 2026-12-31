import { heldApprovalMessageDisplay } from "@t3tools/client-runtime/thread-policy-approval";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert } from "../../ui/uikit.ts";
import { type RewindCard, useRewindCards } from "./rewindPutBack.ts";

/** A message a rewind took out of its thread and no draft has: to put back, or to discard. */
function RewindCopyCard({ card }: { readonly card: RewindCard }) {
  const m = useMessages();
  const theme = useTheme();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const held = heldApprovalMessageDisplay({ createdBy: "user", ...card.copy.message });
  const run = async (action: () => Promise<string | null>) => {
    setBusy(true);
    setError(null);
    setError(await action());
    setBusy(false);
  };
  const discard = async () => {
    const confirmed = await confirmAlert({
      title: m(msg("Discard this message?")),
      message: m(msg("This may be the only copy, and the rewind may still finish.")),
      confirmTitle: m(msg("Discard")),
      destructive: true,
    });
    if (confirmed) await run(card.onDiscard);
  };
  const actions = [
    { label: m(msg("Discard")), onPress: () => void discard() },
    ...(card.onUse
      ? [{ label: m(msg("Put back in composer")), onPress: () => void run(card.onUse!) }]
      : []),
  ];
  return (
    <View layout={{ gap: 4, padding: 8 }}>
      <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
        {m(msg("Message from a rewind"))}
      </Text>
      <Text fontSize={13} color={theme.muted}>
        {m(
          msg(
            "This message did not return to the composer. The rewind may still finish, so this copy stays until you put it back or discard it.",
          ),
        )}
      </Text>
      <View layout={{ gap: 4, padding: 12 }} style={{ background: theme.subtle, cornerRadius: 12 }}>
        {held.text === "" ? null : (
          <Text fontSize={14} color={theme.foreground}>
            {held.text}
          </Text>
        )}
        {held.attachmentNames.length === 0 ? null : (
          <Text fontSize={13} color={theme.muted}>
            {held.attachmentNames.join("\n")}
          </Text>
        )}
      </View>
      {error === null ? null : (
        <Text fontSize={13} color={theme.danger}>
          {error}
        </Text>
      )}
      <View layout={{ flexDirection: "row", gap: 16 }}>
        {actions.map(({ label, onPress }) => (
          <Pressable
            key={label}
            disabled={busy}
            onPress={onPress}
            layout={{ minHeight: 44, justifyContent: "center" }}
          >
            <Text fontSize={14} color={theme.foreground}>
              {label}
            </Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

/** The thread's messages from rewinds, except one this app is still rewinding or putting back. */
export function RewindCopyCards(props: { readonly threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const cards = useRewindCards(props.threadRef, () =>
    m(msg("The message could not be discarded. Try again.")),
  );
  if (cards.length === 0) return null;
  return (
    <View>
      {cards.map((card) => (
        <RewindCopyCard key={card.copy.commandId} card={card} />
      ))}
    </View>
  );
}
