import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { PluginContextRecord } from "@t3tools/contracts/composerContext";
import type { PluginOperationScope } from "@t3tools/contracts/plugins";
import type { RegisteredContextCodec } from "@t3tools/plugin-api/ui-registry";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { BookOpenIcon, SearchIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { composerDraftHasUserContent, useComposerDraftStore } from "~/composerDraftStore";
import { useUiComposition } from "~/federation/uiComposition";
import { useProject, useThreadShell } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { environmentSession, useEnvironmentScope, useEnvironmentSessionId } from "~/state/session";
import { workspaceRuntimeRequestGeneration } from "../plugins/workspaceRuntimeRequests";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { ComposerControl } from "./ComposerControl";
import {
  bindComposerContext,
  reattachInlineComposerContexts,
  resolveComposerContext,
} from "./composerContextAction";
import type { ComposerContextDraft } from "./composerContextDraft";

type Owner = NonNullable<ReturnType<typeof bindComposerContext>>;
type Choices = Awaited<ReturnType<Owner["search"]>>;

function ContextPicker({
  scope,
  entry,
}: {
  scope: PluginOperationScope;
  entry: RegisteredContextCodec;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<{ owner: Owner; choices: Choices }>();
  const [status, setStatus] = useState<"busy" | "failed" | null>(null);
  const request = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release reads when this draft, session or registration leaves the composer
  useLayoutEffect(() => () => request.current?.abort(), []);
  const reset = () => {
    request.current?.abort();
    setStatus(null);
    setResults(undefined);
  };
  const run = async (choice?: Choices[number]) => {
    const owner = choice ? results?.owner : bindComposerContext(scope, entry);
    reset();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setStatus("busy");
    try {
      if (!owner?.current()) {
        setStatus("failed");
        return;
      }
      if (choice) {
        const target = scopeThreadRef(scope.environmentId, scope.threadId);
        // An action prepares a whole request, which can stand alone only in an empty draft.
        const isInline = composerDraftHasUserContent(
          useComposerDraftStore.getState().getComposerDraft(target),
        );
        const added = isInline
          ? { inline: await owner.selectInline(choice, signal) }
          : { draft: await owner.select(choice, signal) };
        if (signal.aborted) return;
        const store = useComposerDraftStore.getState();
        if (
          !owner.current() ||
          !("inline" in added
            ? store.addExtensionContext(target, added.inline)
            : store.setExtensionContext(scope, added.draft))
        ) {
          setStatus("failed");
          return;
        }
        setOpen(false);
      } else {
        const choices = await owner.search(query, signal);
        if (signal.aborted) return;
        setResults({ owner, choices });
      }
      setStatus(null);
    } catch {
      if (!signal.aborted) setStatus("failed");
    }
  };
  const label = entry.codec.action?.label;
  const choices = results?.owner.current() ? results.choices : undefined;
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        reset();
        setQuery("");
        setOpen(next);
      }}
    >
      <PopoverTrigger render={<ComposerControl aria-label={label} title={label} />}>
        <BookOpenIcon />
      </PopoverTrigger>
      <PopoverPopup
        width="md"
        side="top"
        padding="compact"
        onKeyDown={(event) => event.stopPropagation()}
      >
        <div className="flex flex-col gap-2">
          <span className="text-sm font-medium">{label}</span>
          <div className="flex items-center gap-1">
            <Input
              type="search"
              maxLength={256}
              value={query}
              aria-label={label}
              placeholder={gt`Search`}
              onChange={(event) => {
                reset();
                setQuery(event.currentTarget.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  if (query.trim() && status !== "busy") void run();
                }
              }}
            />
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={gt`Search`}
              disabled={!query.trim() || status === "busy"}
              onClick={() => void run()}
            >
              <SearchIcon />
            </Button>
          </div>
          {status || choices?.length === 0 ? (
            <span role="status" className="text-sm text-muted-foreground">
              {status === "busy"
                ? gt`Loading…`
                : status === "failed"
                  ? gt`This context is no longer available.`
                  : gt`No results found.`}
            </span>
          ) : null}
          {choices?.map((choice) => (
            <Button
              key={choice.reference}
              type="button"
              size="sm"
              variant="ghost"
              className="h-auto justify-start text-left"
              onClick={() => void run(choice)}
            >
              <span className="whitespace-normal wrap-anywhere">{choice.label}</span>
            </Button>
          ))}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function InlineContextBanner({
  scope,
  records,
  active,
}: {
  scope: PluginOperationScope;
  records: ReadonlyArray<PluginContextRecord>;
  active: boolean;
}) {
  const gt = useGT();
  const [status, setStatus] = useState<"busy" | "failed" | null>(null);
  const [attached, setAttached] = useState<{
    records: ReadonlyArray<PluginContextRecord>;
    text: string;
  }>();
  const request = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release the read when this draft leaves the composer
  useLayoutEffect(() => () => request.current?.abort(), []);
  const reattach = async () => {
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setStatus("busy");
    try {
      const store = useComposerDraftStore.getState();
      const target = scopeThreadRef(scope.environmentId, scope.threadId);
      const prompt = store.getComposerDraft(target)?.prompt ?? "";
      const fresh = await reattachInlineComposerContexts(scope, prompt, records, signal);
      if (signal.aborted) return;
      if (!fresh.current() || !store.replaceExtensionContexts(target, records, fresh.records)) {
        setStatus("failed");
        return;
      }
      setAttached({ records: fresh.records, text: fresh.text });
      setStatus(null);
    } catch {
      if (!signal.aborted) setStatus("failed");
    }
  };
  const showsText = !!attached && records.every((record) => attached.records.includes(record));
  return (
    <ComposerBannerStack
      items={[
        {
          id: "inline-plugin-context",
          icon: <BookOpenIcon />,
          variant: status === "failed" ? "warning" : "info",
          title:
            status === "failed"
              ? gt`This context is no longer available.`
              : records.map((record) => record.label).join(", "),
          description:
            status === "busy"
              ? gt`Loading…`
              : status === null && showsText
                ? attached.text
                : undefined,
          actions: (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={!active || status === "busy"}
              onClick={() => void reattach()}
            >
              {gt`Attach again`}
            </Button>
          ),
        },
      ]}
    />
  );
}

function LiveContextActions({
  scope,
  entries,
  draft,
  inline,
}: {
  scope: PluginOperationScope;
  entries: readonly RegisteredContextCodec[];
  draft?: ComposerContextDraft | undefined;
  inline?: ReadonlyArray<PluginContextRecord> | undefined;
}) {
  const gt = useGT();
  const { environmentId } = scope;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const session = useAtomValue(environmentSession.transportSessionAtom(environmentId), (value) =>
    Option.getOrNull(AsyncResult.getOrElse(value, () => Option.none())),
  );
  const sessionId = useEnvironmentSessionId(environmentId);
  const project = useProject(scope);
  const thread = useThreadShell(scopeThreadRef(environmentId, scope.threadId));
  const read = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const operate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const active = !!(
    session &&
    sessionId &&
    read &&
    operate &&
    project &&
    !project.isScratch &&
    project.archivedAt == null &&
    thread?.projectId === scope.projectId &&
    thread.archivedAt == null &&
    !thread.hasPendingApprovals &&
    !thread.hasPendingUserInput
  );
  if (draft) {
    const available = active && resolveComposerContext(scope, draft) !== null;
    return (
      <ComposerBannerStack
        items={[
          {
            id: "plugin-context",
            icon: <BookOpenIcon />,
            variant: available ? "info" : "warning",
            title: available
              ? draft.label
              : gt`This context is no longer available. Remove it or attach it again.`,
            description: available ? draft.command : undefined,
            dismissLabel: available ? gt`Remove ${{ name: draft.label }}` : gt`Remove`,
            onDismiss: () => {
              const store = useComposerDraftStore.getState();
              const target = scopeThreadRef(environmentId, scope.threadId);
              if (store.getComposerDraft(target)?.extensionContext === draft)
                store.setExtensionContext(target, null);
            },
          },
        ]}
      />
    );
  }
  if (inline?.length)
    return (
      <InlineContextBanner
        key={JSON.stringify([scope, sessionId])}
        scope={scope}
        records={inline}
        active={active}
      />
    );
  if (!active) return null;
  return entries.map((entry) => {
    const generation = workspaceRuntimeRequestGeneration(config, scope, entry);
    return generation &&
      entry.codec.action &&
      typeof entry.codec.action.search === "function" &&
      typeof entry.codec.action.label === "string" &&
      entry.codec.action.label.trim() &&
      entry.codec.action.label.length <= 200 ? (
      <ContextPicker
        key={JSON.stringify([entry.id, entry.instanceId, generation, sessionId, scope])}
        scope={scope}
        entry={entry}
      />
    ) : null;
  });
}

export function ComposerContextActions({
  scope,
  draft,
  inline,
}: {
  scope: PluginOperationScope;
  draft?: ComposerContextDraft | undefined;
  inline?: ReadonlyArray<PluginContextRecord> | undefined;
}) {
  const registry = useUiComposition();
  const { contextCodecs } = useSyncExternalStore(
    registry.subscribe,
    registry.getSnapshot,
    registry.getSnapshot,
  );
  if (!draft && !inline?.length && !contextCodecs.some((entry) => entry.codec.action)) return null;
  return <LiveContextActions scope={scope} entries={contextCodecs} draft={draft} inline={inline} />;
}
