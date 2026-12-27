import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT } from "gt-react";
import { type ComponentProps, useState } from "react";

import {
  removeRewindCopy,
  type RewindCopy,
  useRewindCopies,
  useRewindCopyStore,
} from "../../rewindCopies";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { useUiCompositionValue } from "../../federation/uiComposition";
import { HeldMessage } from "./HeldMessage";

/** Text that is in no composer: to use, or to discard after a question. */
export function KeptMessageCard(props: {
  readonly title: string;
  readonly note: string;
  readonly message: ComponentProps<typeof HeldMessage>["message"];
  readonly useLabel: string;
  /** Absent where there is no composer. Both return the error to show, if any. */
  readonly onUse?: (() => Promise<string | null>) | undefined;
  readonly onDiscard: () => Promise<string | null>;
  readonly question: string;
}) {
  const { title, onUse, onDiscard } = props;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const run = async (action: () => Promise<string | null>) => {
    setBusy(true);
    setError(null);
    setError(await action());
    setBusy(false);
  };
  return (
    <section
      aria-label={title}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-4"
    >
      <h3 className="text-sm font-medium text-foreground">{title}</h3>
      <p className="text-xs text-muted-foreground">{props.note}</p>
      <HeldMessage message={props.message} className="max-h-[min(18rem,22vh)]" />
      <div className="flex flex-wrap items-center justify-end gap-2">
        {error !== null ? (
          <p
            role="alert"
            className="min-w-0 flex-1 basis-full text-xs sm:basis-48 text-destructive-foreground"
          >
            {error}
          </p>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="ghost-muted"
          disabled={busy}
          onClick={() => setConfirming(true)}
        >
          <T>Discard</T>
        </Button>
        {onUse ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void run(onUse)}
          >
            {props.useLabel}
          </Button>
        ) : null}
      </div>
      <AlertDialog open={confirming} onOpenChange={(open) => setConfirming(open)}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Discard this message?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>{props.question}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setConfirming(false);
                void run(onDiscard);
              }}
            >
              <T>Discard</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </section>
  );
}

/** A message a rewind took out of its thread and no draft has: to put back, or to discard. */
export function RewindCopyCard(props: {
  readonly copy: RewindCopy;
  readonly onPutBack?: (copy: RewindCopy) => Promise<string | null>;
}) {
  const { copy, onPutBack } = props;
  const gt = useGT();
  const provider = useUiCompositionValue((state) => state.draftHistory);
  const discard = (item: RewindCopy) => removeRewindCopy(item.commandId);
  const error = () => gt`The message could not be discarded. Try again.`;
  const actions = provider?.rewindActions(copy, onPutBack, discard, error) ?? {
    onUse: onPutBack && (() => onPutBack(copy)),
    onDiscard: () => discard(copy).then(() => null, error),
  };
  return (
    <KeptMessageCard
      title={gt`Message from a rewind`}
      note={gt`This message did not return to the composer. The rewind may still finish, so this copy stays until you put it back or discard it.`}
      message={{ createdBy: "user", ...copy.message }}
      useLabel={gt`Put back in composer`}
      {...actions}
      question={gt`This may be the only copy, and the rewind may still finish.`}
    />
  );
}

/** The thread's messages from rewinds, except one this page is still rewinding or has in hand. */
export function RewindCopyCards(props: {
  readonly threadRef: ScopedThreadRef;
  readonly onPutBack: (copy: RewindCopy) => Promise<string | null>;
}) {
  const { environmentId, threadId } = props.threadRef;
  const copies = useRewindCopies();
  const inHand = useRewindCopyStore((state) => state.inHand);
  const provider = useUiCompositionValue((state) => state.draftHistory);
  const shown =
    provider?.rewindCards(copies, inHand, props.threadRef) ??
    copies.filter(
      (copy) =>
        copy.environmentId === environmentId &&
        copy.threadId === threadId &&
        !inHand.has(copy.commandId),
    );
  if (shown.length === 0) return null;
  return (
    <div className="mb-2 flex max-h-[60vh] flex-col gap-2 overflow-y-auto">
      {shown.map((copy) => (
        <RewindCopyCard key={copy.commandId} copy={copy} onPutBack={props.onPutBack} />
      ))}
    </div>
  );
}
