import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent } from "react";
import type { Lens } from "@coldtea/pr-lens-schema";
import type { PullRequestCodeViewProps, UiPlugin } from "@t3tools/plugin-api/ui";

import type { Anchor, ReviewGraph } from "./graph.ts";
import { prLensIdentity } from "./identity.ts";
import styles from "./layout.module.css";

type ReviewLayoutProps = PullRequestCodeViewProps;
type DiagramTools = Pick<typeof import("./graph.ts"), "renderDiagram" | "sourceAnchors">;

const graphPath = ".github/pr-lens.graph.json";
const lensLabels = {
  architecture: "Architecture",
  "data-flow": "Data flow",
  "data-model": "Data model",
} satisfies Record<Lens, string>;

const maxLocalGraphBytes = 1024 * 1024;

const messages = {
  loading: "Loading PR Lens graph…",
  unavailable: "No PR Lens graph is available in this revision.",
  unsupported: "This graph uses a newer or unsupported PR Lens schema version.",
  invalid: "This file is not a valid PR Lens GraphDoc.",
  empty: "This graph has no renderable diagrams.",
  tooLarge: "This PR Lens graph exceeds the size limit.",
  inactive: "The review changed before the graph could be opened.",
  failed: "The PR Lens graph could not be read.",
  differentReview: "This graph describes a different repository or pull request.",
} as const;

type GraphState =
  | { readonly status: "idle" }
  | { readonly status: keyof typeof messages }
  | {
      readonly status: "ready";
      readonly graph: ReviewGraph;
      readonly linesMatch: boolean;
      readonly tools: DiagramTools;
    };

function GraphPanel({
  url,
  headOid,
  commitOid,
  readRevisionFile,
  revealLocation,
}: ReviewLayoutProps) {
  const titleId = useId();
  const picker = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const [state, setState] = useState<GraphState>({ status: "idle" });
  const canReadRevision = typeof readRevisionFile === "function";
  const canRevealLocation = typeof revealLocation === "function";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Aborts the in-flight graph read when this panel unmounts.
  useEffect(() => () => request.current?.abort(), []);

  function beginRead() {
    request.current?.abort();
    const next = new AbortController();
    request.current = next;
    setState({ status: "loading" });
    return next.signal;
  }

  async function showGraph(text: string, signal: AbortSignal, readRevision?: string) {
    const tools = await import("./graph.ts");
    if (signal.aborted) return;
    const { decodeReviewGraph, graphProvenance } = tools;
    const decoded = decodeReviewGraph(text);
    if (decoded.status !== "ready") {
      setState(decoded);
      return;
    }
    const revision = commitOid ?? headOid;
    if (readRevision && revision && readRevision.toLowerCase() !== revision.toLowerCase()) {
      setState({ status: "inactive" });
      return;
    }
    const provenance = graphProvenance(decoded.graph.doc, url, revision ?? readRevision ?? null);
    setState(
      provenance === "different-review"
        ? { status: "differentReview" }
        : { ...decoded, linesMatch: provenance === "matched", tools },
    );
  }

  async function loadFromRevision() {
    if (!canReadRevision) return;
    const signal = beginRead();
    try {
      const result = await readRevisionFile(graphPath);
      if (signal.aborted) return;
      if (result.status === "ok" && typeof result.text === "string") {
        await showGraph(result.text, signal, result.revision);
        return;
      }
      switch (result.status) {
        case "unavailable":
        case "inactive":
          setState({ status: result.status });
          break;
        case "too-large":
          setState({ status: "tooLarge" });
          break;
        default:
          setState({ status: "failed" });
      }
    } catch {
      if (!signal.aborted) setState({ status: "failed" });
    }
  }

  async function openLocalGraph(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    const signal = beginRead();
    if (file.size > maxLocalGraphBytes) {
      setState({ status: "tooLarge" });
      return;
    }
    try {
      await showGraph(await file.text(), signal);
    } catch {
      if (!signal.aborted) setState({ status: "failed" });
    }
  }

  return (
    <section className={styles.panel} aria-labelledby={titleId}>
      <header className={styles.header}>
        <h2 id={titleId}>PR Lens</h2>
        <div className={styles.actions}>
          {canReadRevision && (
            <button type="button" onClick={loadFromRevision}>
              Load from revision
            </button>
          )}
          <button type="button" onClick={() => picker.current?.click()}>
            Open graph…
          </button>
          <input
            ref={picker}
            type="file"
            accept=".json,application/json"
            hidden
            onChange={openLocalGraph}
          />
        </div>
      </header>
      {state.status === "idle" && (
        <p className={styles.note}>
          {canReadRevision ? (
            <>
              Load <code>{graphPath}</code> from this revision or open a local GraphDoc.
            </>
          ) : (
            "This T3 Code host supports opening local GraphDocs here."
          )}
        </p>
      )}
      {state.status !== "idle" && state.status !== "ready" && (
        <p className={styles.note} role="status">
          {messages[state.status]}
        </p>
      )}
      {state.status === "ready" && (
        <ReviewDiagrams
          graph={state.graph}
          tools={state.tools}
          linesMatch={state.linesMatch}
          revealLocation={canRevealLocation ? revealLocation : undefined}
        />
      )}
    </section>
  );
}

function ReviewDiagrams({
  graph,
  tools,
  linesMatch,
  revealLocation,
}: {
  readonly graph: ReviewGraph;
  readonly tools: DiagramTools;
  readonly linesMatch: boolean;
  readonly revealLocation: ReviewLayoutProps["revealLocation"] | undefined;
}) {
  const [selected, setSelected] = useState<Lens | undefined>();
  const lens = selected ?? graph.lenses[0];
  const diagram = useMemo(() => {
    if (!lens) return null;
    try {
      return tools.renderDiagram(graph.doc, lens);
    } catch {
      return null;
    }
  }, [graph, lens, tools]);
  const anchors = useMemo(
    () => (lens ? tools.sourceAnchors(graph.doc, lens) : []),
    [graph, lens, tools],
  );

  return (
    <>
      {!linesMatch && (
        <p className={styles.note} role="status">
          This graph names another source revision. File jumps are available without line positions.
        </p>
      )}
      {graph.lenses.length > 1 && (
        <div className={styles.actions} role="group" aria-label="Diagrams">
          {graph.lenses.map((entry) => (
            <button
              key={entry}
              type="button"
              aria-pressed={entry === lens}
              onClick={() => setSelected(entry)}
            >
              {lensLabels[entry]}
            </button>
          ))}
        </div>
      )}
      {diagram && lens ? (
        <div
          className={styles.diagram}
          role="region"
          aria-label={`${lensLabels[lens]} diagram`}
          tabIndex={0}
        >
          <img {...diagram} alt={`${graph.doc.title} (${lensLabels[lens]})`} draggable={false} />
        </div>
      ) : (
        <p className={styles.note} role="status">
          This diagram could not be drawn.
        </p>
      )}
      {graph.doc.summary && <p className={styles.note}>{graph.doc.summary}</p>}
      {anchors.length > 0 &&
        (revealLocation ? (
          <SourceLocations
            key={lens}
            anchors={anchors}
            linesMatch={linesMatch}
            revealLocation={revealLocation}
          />
        ) : (
          <p className={styles.note}>Source jumps require a newer T3 Code host.</p>
        ))}
    </>
  );
}

function SourceLocations({
  anchors,
  linesMatch,
  revealLocation,
}: {
  readonly anchors: readonly Anchor[];
  readonly linesMatch: boolean;
  readonly revealLocation: NonNullable<ReviewLayoutProps["revealLocation"]>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [notice, setNotice] = useState("");
  const request = useRef<AbortController | null>(null);
  const references = linesMatch
    ? anchors
    : [...new Map(anchors.map((anchor) => [anchor.path, anchor])).values()];

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Aborts the in-flight location reveal when this list unmounts.
  useEffect(() => () => request.current?.abort(), []);

  async function reveal(anchor: Anchor) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setNotice("");
    try {
      const result = await revealLocation(anchor.path, linesMatch ? anchor.position : undefined);
      if (controller.signal.aborted) return;
      switch (result.status) {
        case "accepted":
          break;
        case "stale":
          setNotice("The review changed before T3 Code could open this source location.");
          break;
        case "unavailable":
        case "invalid-line":
          setNotice("This source location is unavailable in the current diff.");
          break;
        default:
          setNotice("T3 Code could not open this source location.");
      }
    } catch {
      if (!controller.signal.aborted) setNotice("T3 Code could not open this source location.");
    }
  }

  return (
    <details onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary>Source locations</summary>
      {expanded && (
        <ul className={styles.references}>
          {references.map((anchor) => (
            <li key={JSON.stringify([anchor.path, anchor.position?.line, anchor.position?.side])}>
              <button type="button" onClick={() => void reveal(anchor)}>
                <span>{anchor.label}</span>
                <code>
                  {anchor.path}
                  {linesMatch && anchor.position && `:${anchor.position.line}`}
                </code>
                {linesMatch && anchor.position?.side === "left" && <span>Base</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className={styles.note} role="status">
        {notice}
      </p>
    </details>
  );
}

function ReviewLayout(props: ReviewLayoutProps) {
  const scope = JSON.stringify([props.environmentId, props.url, props.headOid, props.commitOid]);
  return (
    <div className={styles.layout}>
      <GraphPanel key={scope} {...props} />
      <div className={styles.diff}>{props.children}</div>
    </div>
  );
}

export const uiPlugin = {
  ...prLensIdentity,
  target: "web",
  contributions: [{ localId: "diagrams", kind: "pull-request.code-view", Component: ReviewLayout }],
} satisfies UiPlugin;
