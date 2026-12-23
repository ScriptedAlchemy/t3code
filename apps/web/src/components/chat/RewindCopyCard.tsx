import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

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
import { HeldMessage } from "./HeldMessage";

/** A message a rewind took out of its thread and no draft has: to put back, or to discard. */
export function RewindCopyCard(props: {
  readonly copy: RewindCopy;
  /** Absent where there is no composer to put it back in. Returns the error to show, if any. */
  readonly onPutBack?: (copy: RewindCopy) => Promise<string | null>;
}) {
  const { copy, onPutBack } = props;
  const gt = useGT();
  const title = gt`Message from a rewind`;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const run = async (action: () => Promise<string | null>) => {
    setBusy(true);
    setError(null);
    setError(await action());
    setBusy(false);
  };
  const discard = () =>
    run(() =>
      removeRewindCopy(copy.commandId).then(
        () => null,
        () => gt`The message could not be discarded. Try again.`,
      ),
    );
  return (
    <section
      aria-label={title}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-4"
    >
      <h3 className="text-sm font-medium text-foreground">{title}</h3>
      <p className="text-xs text-muted-foreground">
        <T>
          This message did not return to the composer. The rewind may still finish, so this copy
          stays until you put it back or discard it.
        </T>
      </p>
      <HeldMessage
        message={{ createdBy: "user", ...copy.message }}
        className="max-h-[min(18rem,22vh)]"
      />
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
        {onPutBack ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void run(() => onPutBack(copy))}
          >
            <T>Put back in composer</T>
          </Button>
        ) : null}
      </div>
      <AlertDialog open={confirming} onOpenChange={(open) => setConfirming(open)}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Discard this message?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>This may be the only copy, and the rewind may still finish.</T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setConfirming(false);
                void discard();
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

/** The thread's messages from rewinds, except one this page is still rewinding or has in hand. */
export function RewindCopyCards(props: {
  readonly threadRef: ScopedThreadRef;
  readonly onPutBack: (copy: RewindCopy) => Promise<string | null>;
}) {
  const { environmentId, threadId } = props.threadRef;
  const copies = useRewindCopies();
  const inHand = useRewindCopyStore((state) => state.inHand);
  const shown = copies.filter(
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
