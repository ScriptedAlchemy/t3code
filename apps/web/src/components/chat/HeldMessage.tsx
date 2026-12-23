import { heldApprovalMessageDisplay } from "@t3tools/client-runtime/thread-policy-approval";
import { PaperclipIcon } from "lucide-react";
import { useGT } from "gt-react";

import { cn } from "~/lib/utils";

/** The whole of a message that is in neither the thread nor a draft, with its attachments' names. */
export function HeldMessage(props: {
  readonly message: Parameters<typeof heldApprovalMessageDisplay>[0];
  readonly className?: string;
}) {
  const gt = useGT();
  const held = heldApprovalMessageDisplay(props.message);
  return (
    <div
      role="group"
      aria-label={gt`Held message`}
      className={cn(
        "flex max-h-72 min-w-0 flex-col gap-2 overflow-y-auto rounded-lg bg-muted/50 p-3",
        props.className,
      )}
    >
      {held.text !== "" ? (
        <p className="whitespace-pre-wrap wrap-anywhere text-sm text-foreground">{held.text}</p>
      ) : null}
      {held.attachmentNames.length > 0 ? (
        <ul className="flex flex-col gap-1 text-xs text-muted-foreground">
          {held.attachmentNames.map((name, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- names can repeat and never move
            <li key={index} className="flex min-w-0 items-center gap-1.5">
              <PaperclipIcon aria-hidden className="size-3 shrink-0" />
              <span className="truncate">{name}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
