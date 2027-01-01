import { heldApprovalMessageDisplay } from "@t3tools/client-runtime/thread-policy-approval";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { type RewindCard, useRewindCards } from "../../state/rewind-put-back";

/** A message a rewind took out of its thread and no draft has: to put back, or to discard. */
function RewindCopyCard({ card }: { readonly card: RewindCard }) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const held = heldApprovalMessageDisplay({ createdBy: "user", ...card.copy.message });
  const run = async (action: () => Promise<string | null>) => {
    setBusy(true);
    setError(null);
    setError(await action());
    setBusy(false);
  };
  const discard = () =>
    void Dialog.confirm({
      title: gt`Discard this message?`,
      message: gt`This may be the only copy, and the rewind may still finish.`,
      confirmText: gt`Discard`,
      destructive: true,
      onConfirm: () => void run(card.onDiscard),
    });
  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <Text accessibilityRole="header" className="font-t3-bold text-base text-foreground">
        {gt`Message from a rewind`}
      </Text>
      <Text className="font-sans text-xs text-foreground-muted">
        {gt`This message did not return to the composer. The rewind may still finish, so this copy stays until you put it back or discard it.`}
      </Text>
      <View className="gap-2 rounded-xl bg-subtle p-3">
        {held.text !== "" ? (
          <Text selectable className="font-sans text-sm text-foreground">
            {held.text}
          </Text>
        ) : null}
        {held.attachmentNames.length > 0 ? (
          <Text className="font-sans text-xs text-foreground-muted">
            {held.attachmentNames.join("\n")}
          </Text>
        ) : null}
      </View>
      {error !== null ? (
        <Text accessibilityLiveRegion="polite" className="font-sans text-xs text-destructive">
          {error}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap justify-end gap-2">
        <Button label={gt`Discard`} tone="secondary" disabled={busy} onPress={discard} />
        {card.onUse ? (
          <Button
            label={gt`Put back in composer`}
            loading={busy}
            onPress={() => void run(card.onUse!)}
          />
        ) : null}
      </View>
    </View>
  );
}

/** The thread's messages from rewinds, except one this app is still rewinding or putting back. */
export function RewindCopyCards(props: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const cards = useRewindCards(
    props.threadRef,
    () => gt`The message could not be discarded. Try again.`,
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
