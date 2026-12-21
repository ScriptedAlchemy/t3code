import { PLUGIN_OPERATION_MAX_DEADLINE_MS } from "@t3tools/contracts";
import {
  useFeatureClient,
  type FeatureScope,
  type ProjectSymbolSearch,
  type ProjectSymbolSearchResult,
} from "@t3tools/plugin-api/feature-client";
import { ComposerParts, useComposerController, type UiPlugin } from "@t3tools/plugin-api/ui";
import { useEffect, useRef, useState } from "react";

import { identity, maxQueryLength, search, type SearchResult } from "./operation.ts";
import styles from "./search.module.css";

type SearchStatus = SearchResult | ProjectSymbolSearchResult | "busy" | "unavailable";

function SearchDialog(
  target: { readonly scope: FeatureScope } | { readonly project: ProjectSymbolSearch },
) {
  const project = "project" in target ? target.project : null;
  const client = useFeatureClient();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  // The submitted query stays live until the text changes or the dialog closes.
  const active = useRef<AbortController | null>(null);
  const [text, setText] = useState("");
  const [response, setResponse] = useState<{
    readonly project: ProjectSymbolSearch | null;
    readonly status: SearchStatus;
  } | null>(null);
  const result = response?.project === project ? response.status : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The query belongs to this mounted thread and session; the host revokes it on project changes.
  useEffect(() => () => active.current?.abort(), []);

  function stop() {
    active.current?.abort();
    active.current = null;
  }

  function closeDialog() {
    stop();
    setResponse(null);
    dialog.current?.close();
  }

  async function submit() {
    const query = text.trim();
    if (!query || result === "busy") return;
    stop();
    const request = new AbortController();
    active.current = request;
    const show = (status: SearchStatus) => {
      if (!request.signal.aborted) setResponse({ project, status });
    };
    show("busy");
    try {
      let status: SearchStatus = "unavailable";
      if ("scope" in target) {
        const reply = await client.invoke(identity, search, query, {
          scope: target.scope,
          deadlineMs: PLUGIN_OPERATION_MAX_DEADLINE_MS,
          signal: request.signal,
        });
        if (reply.ok) status = reply.value;
      } else {
        status =
          (await target.project.search(query, request.signal, (next) =>
            show(next ?? "unavailable"),
          )) ?? "unavailable";
      }
      show(status);
    } catch {
      show("unavailable");
    }
  }

  return (
    <>
      <ComposerParts.ActionButton
        onClick={() => {
          dialog.current?.showModal();
          input.current?.focus();
        }}
      >
        Find symbol
      </ComposerParts.ActionButton>
      <dialog
        ref={dialog}
        className={styles.dialog}
        aria-label="TraceDecay symbol search"
        onCancel={closeDialog}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Escape" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            closeDialog();
          }
        }}
      >
        <div className={styles.row}>
          <strong>TraceDecay symbol search</strong>
          <ComposerParts.ActionButton onClick={closeDialog}>Close</ComposerParts.ActionButton>
        </div>
        <div className={styles.row}>
          <input
            ref={input}
            form=""
            type="search"
            aria-label="Symbol name"
            placeholder="Symbol name"
            maxLength={maxQueryLength}
            value={text}
            readOnly={result === "busy"}
            onChange={(event) => {
              stop();
              setText(event.currentTarget.value);
              setResponse(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void submit();
              }
            }}
          />
          <ComposerParts.ActionButton
            disabled={!text.trim() || result === "busy"}
            onClick={() => void submit()}
          >
            Search
          </ComposerParts.ActionButton>
        </div>
        {project && <div className={styles.status}>{project.checkoutDescription}</div>}
        <div role="status" className={styles.status}>
          {!project &&
            result === null &&
            "Search a sample of Git-listed files in this thread’s checkout."}
          {result === "busy" && "Searching this checkout…"}
          {result === "unavailable" && "Symbol search is unavailable for this checkout."}
          {result && typeof result === "object" && (
            <>
              {"indexNotice" in result && result.indexNotice
                ? result.indexNotice
                : result.symbols.length === 0 && "No matches. "}
              {"filesIndexed" in result && (
                <>
                  Searched {result.filesIndexed} sampled{" "}
                  {result.filesIndexed === 1 ? "file" : "files"}.
                  {result.resultLimitReached && " Showing the top matches."}
                </>
              )}
            </>
          )}
        </div>
        {result && typeof result === "object" && result.symbols.length > 0 && (
          <ol>
            {result.symbols.map((symbol) => (
              <li key={JSON.stringify(symbol)}>
                <strong>{symbol.name}</strong> <span>{symbol.kind}</span>
                <code>
                  {symbol.path}:{symbol.startLine}
                </code>
              </li>
            ))}
          </ol>
        )}
      </dialog>
    </>
  );
}

function SymbolSearch() {
  const {
    snapshot: { environmentId, projectId, threadId },
  } = useComposerController();
  const client = useFeatureClient();
  if (projectId && threadId) {
    const scope = { environmentId, projectId, threadId };
    if (client.availability(identity, search, scope).available) {
      return <SearchDialog scope={scope} />;
    }
  }
  if (projectId && threadId === null && client.projectSymbolSearch) {
    return <SearchDialog project={client.projectSymbolSearch} />;
  }
  return (
    <ComposerParts.ActionButton disabled onClick={() => {}}>
      Symbol search unavailable
    </ComposerParts.ActionButton>
  );
}

export const uiPlugin = {
  ...identity,
  target: "web",
  contributions: [{ localId: "symbols", kind: "toolbar", Component: SymbolSearch }],
} satisfies UiPlugin;
