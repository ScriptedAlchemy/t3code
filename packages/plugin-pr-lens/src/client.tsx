import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent } from "react";
import type { Lens } from "@coldtea/pr-lens-schema";
import type { PullRequestCodeViewProps, UiPlugin } from "@t3tools/plugin-api/ui";

import type { Anchor, AnchorTrust, ReviewGraph } from "./graph.ts";
import { prLensIdentity } from "./identity.ts";
import styles from "./layout.module.css";

type ReviewLayoutProps = PullRequestCodeViewProps;
type RevealLocation = NonNullable<ReviewLayoutProps["revealLocation"]>;
type DiagramTools = Pick<typeof import("./graph.ts"), "reviewAnchorPosition" | "sourceAnchors"> &
  Pick<typeof import("./diagram.ts"), "diagramBands" | "renderDiagramTargets">;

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
      readonly trust: AnchorTrust;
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
    const [graph, diagram] = await Promise.all([import("./graph.ts"), import("./diagram.ts")]);
    if (signal.aborted) return;
    const { anchorTrust, decodeReviewGraph, graphProvenance } = graph;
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
        : {
            ...decoded,
            trust: anchorTrust(decoded.graph.doc, revision ?? readRevision ?? null),
            tools: { ...graph, ...diagram },
          },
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
          trust={state.trust}
          revealLocation={canRevealLocation ? revealLocation : undefined}
        />
      )}
    </section>
  );
}

function ReviewDiagrams({
  graph,
  tools,
  trust,
  revealLocation,
}: {
  readonly graph: ReviewGraph;
  readonly tools: DiagramTools;
  readonly trust: AnchorTrust;
  readonly revealLocation: RevealLocation | undefined;
}) {
  const [selected, setSelected] = useState<Lens | undefined>();
  const [actualSize, setActualSize] = useState(false);
  const lens = selected ?? graph.lenses[0];
  const diagram = useMemo(() => {
    if (!lens) return null;
    try {
      return tools.renderDiagramTargets(graph.doc, lens);
    } catch {
      return null;
    }
  }, [graph, lens, tools]);
  const anchors = useMemo(
    () => (lens ? tools.sourceAnchors(graph.doc, lens) : []),
    [graph, lens, tools],
  );
  const jumps = useRevealLocation(revealLocation, tools, trust);
  const linesMatch = trust.headMatches;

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
      {diagram && (
        <div className={styles.actions} role="group" aria-label="Diagram size">
          <button type="button" aria-pressed={!actualSize} onClick={() => setActualSize(false)}>
            Fit to width
          </button>
          <button type="button" aria-pressed={actualSize} onClick={() => setActualSize(true)}>
            Actual size
          </button>
        </div>
      )}
      {diagram && lens ? (
        <div
          className={styles.diagram}
          role="region"
          aria-label={`${lensLabels[lens]} diagram`}
          tabIndex={0}
        >
          <div
            className={styles.stage}
            style={{ width: diagram.width, maxWidth: actualSize ? "none" : "100%" }}
          >
            <img
              src={diagram.src}
              width={diagram.width}
              height={diagram.height}
              alt={`${graph.doc.title} (${lensLabels[lens]})`}
              draggable={false}
            />
            {revealLocation &&
              diagram.targets
                .flatMap((target) => tools.diagramBands(target, diagram))
                .map((band) => (
                  <button
                    key={band.key}
                    type="button"
                    className={styles.target}
                    style={band.rect}
                    aria-label={band.label}
                    onClick={() => void jumps.reveal(band.anchor)}
                  />
                ))}
          </div>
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
            tools={tools}
            trust={trust}
            reveal={jumps.reveal}
          />
        ) : (
          <p className={styles.note}>Source jumps require a newer T3 Code host.</p>
        ))}
      <p className={styles.note} role="status">
        {jumps.notice}
      </p>
    </>
  );
}

/**
 * One reveal request at a time, with the host's answer shown as a status line.
 * Every jump goes through `reviewAnchorPosition`, so a line is only sent for a
 * revision the host has proven it is showing.
 */
function useRevealLocation(
  revealLocation: RevealLocation | undefined,
  tools: Pick<DiagramTools, "reviewAnchorPosition">,
  trust: AnchorTrust,
) {
  const [notice, setNotice] = useState("");
  const request = useRef<AbortController | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Aborts the in-flight location reveal when this diagram unmounts.
  useEffect(() => () => request.current?.abort(), []);

  async function reveal(anchor: Anchor) {
    if (!revealLocation) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setNotice("");
    try {
      const result = await revealLocation(anchor.path, tools.reviewAnchorPosition(anchor, trust));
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

  return { notice, reveal };
}

function SourceLocations({
  anchors,
  tools,
  trust,
  reveal,
}: {
  readonly anchors: readonly Anchor[];
  readonly tools: Pick<DiagramTools, "reviewAnchorPosition">;
  readonly trust: AnchorTrust;
  readonly reveal: (anchor: Anchor) => Promise<void>;
}) {
  const [expanded, setExpanded] = useState(false);
  const references = [
    ...new Map(
      anchors.map((anchor) => [
        JSON.stringify([anchor.path, tools.reviewAnchorPosition(anchor, trust)]),
        anchor,
      ]),
    ).values(),
  ];
  // The list shows the line it will actually open, so a base line the host cannot
  // prove reads as the file-only jump it is.
  const shownLine = (anchor: Anchor) => tools.reviewAnchorPosition(anchor, trust)?.line;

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
                  {shownLine(anchor) !== undefined && `:${shownLine(anchor)}`}
                </code>
                {shownLine(anchor) !== undefined && anchor.position?.side === "left" && (
                  <span>Base</span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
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
