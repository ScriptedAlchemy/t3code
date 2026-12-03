import { PluginContextRecord, type ExtensionContextRecord } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T } from "gt-react";
import { PuzzleIcon } from "lucide-react";
import { ContextChipPopover } from "./contextChipParts";

const isPluginContext = Schema.is(PluginContextRecord);

export function ExtensionContextChip(props: {
  readonly record: ExtensionContextRecord;
  readonly sent?: boolean;
  readonly copyMarkdown?: string;
}) {
  const prepared = props.sent && isPluginContext(props.record) ? props.record.prepared : undefined;
  return (
    <ContextChipPopover
      kind="thread"
      icon={<PuzzleIcon />}
      label={props.record.label}
      accessibleLabel={props.record.label}
      copyMarkdown={props.copyMarkdown}
    >
      {prepared ? (
        <div className="max-h-72 space-y-2 overflow-auto text-xs">
          <p className="whitespace-pre-wrap break-words">{prepared.text}</p>
          {prepared.sources.map((source) => (
            <p key={source.sourceId} className="break-words text-muted-foreground">
              {source.sourceId} · {source.sourceRevision}
            </p>
          ))}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          {props.sent ? (
            <T>This context is preserved, but its saved preview is unavailable.</T>
          ) : (
            <T>
              This context is preserved with the message. Its extension prepares it when you send.
            </T>
          )}
        </p>
      )}
    </ContextChipPopover>
  );
}
