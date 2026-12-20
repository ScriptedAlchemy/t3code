import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useRef, useState } from "react";

import { projectCode } from "../../state/projectCode";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { ComposerControl } from "./ComposerControl";

export function DraftSymbolSearch(props: { environmentId: string; projectId: string }) {
  const environmentId = EnvironmentId.make(props.environmentId);
  const projectId = ProjectId.make(props.projectId);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canRead = useAtomValue(projectCode.query.permissionAtom(environmentId));
  const available = canRead && config?.environment.capabilities.projectCode === true;
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const [query, setQuery] = useState<string | null>(null);
  const search = useEnvironmentQuery(
    available && query
      ? projectCode.query({
          environmentId,
          input: { projectId, query: { operation: "search", text: query, limit: 10 } },
        })
      : null,
  );
  const data = available && query && !search.isPending && !search.error ? search.data : null;

  return (
    <>
      <ComposerControl
        disabled={!available}
        onClick={() => {
          dialog.current?.showModal();
          input.current?.focus();
        }}
      >
        {available ? "Find symbol" : "Symbol search unavailable"}
      </ComposerControl>
      <dialog
        ref={dialog}
        aria-label="Project symbol search"
        className="m-auto w-96 max-w-[90vw] rounded-lg border bg-background p-4 text-foreground"
        onClose={() => setQuery(null)}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <label className="block text-sm" htmlFor="draft-symbol-name">
          Search the project's current checkout
        </label>
        <input
          id="draft-symbol-name"
          ref={input}
          type="search"
          form=""
          aria-label="Symbol name"
          value={text}
          maxLength={128}
          className="mt-2 w-full rounded border p-2"
          onChange={(event) => {
            setText(event.currentTarget.value);
            setQuery(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              setQuery(text.trim() || null);
            }
          }}
        />
        <ComposerControl
          disabled={!available || !text.trim()}
          onClick={() => setQuery(text.trim())}
        >
          Search
        </ComposerControl>
        <ComposerControl onClick={() => dialog.current?.close()}>Close</ComposerControl>
        <div role="status">
          {query && search.isPending && "Searching…"}
          {query &&
            (!available || search.error || data?.coverage.state === "unavailable") &&
            "Symbol search is unavailable for this checkout."}
          {data &&
            data.coverage.state !== "unavailable" &&
            data.matches.length === 0 &&
            "No matches."}
        </div>
        {data && data.coverage.state !== "unavailable" && (
          <ul className="space-y-1">
            {data.matches.map(({ symbol }) => (
              <li key={symbol.id}>
                <strong>{symbol.name}</strong>{" "}
                <code>
                  {symbol.path}:{symbol.startLine}
                </code>
              </li>
            ))}
          </ul>
        )}
      </dialog>
    </>
  );
}
