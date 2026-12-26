import type {
  PluginContextPrepared,
  PluginContextSource,
} from "@t3tools/contracts/composerContext";
import { useGT } from "gt-react";
import { BookOpenIcon } from "lucide-react";

import { ContextChipPopover } from "./contextChipParts";

/** Plugin context in a draft or a sent message, with the text and the sources it was read from. */
export function PluginContextChip(props: {
  label: string;
  prepared: Pick<PluginContextPrepared, "text"> | undefined;
  sources: ReadonlyArray<PluginContextSource>;
  copyMarkdown?: string;
}) {
  const gt = useGT();
  return (
    <ContextChipPopover
      kind="neutral"
      icon={<BookOpenIcon />}
      label={props.label}
      accessibleLabel={props.label}
      copyMarkdown={props.copyMarkdown}
    >
      <div className="max-h-72 space-y-2 overflow-auto text-xs">
        {props.prepared ? (
          <p className="whitespace-pre-wrap wrap-anywhere">{props.prepared.text}</p>
        ) : null}
        {props.sources.length > 0 ? (
          <div className="text-secondary-label">
            <p className="font-medium">{gt`Sources`}</p>
            <ul>
              {props.sources.map((source) => (
                <li
                  key={JSON.stringify([source.sourceId, source.sourceRevision])}
                  className="wrap-anywhere"
                >
                  {source.sourceId} · {source.sourceRevision}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </ContextChipPopover>
  );
}
