import type { PluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import type { ComposerSurfaceMount } from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  ComposerExtensionSurface,
  createComposerController,
  useComposerController,
} from "@t3tools/plugin-api/ui";
import type {
  ComposerUiRegistry,
  ComposerUiRegistrySnapshot,
} from "@t3tools/plugin-api/ui-registry";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { ComposerExtensionActionButton } from "../components/chat/ComposerExtensionSurface";
import { observeResize } from "../lib/observeResize";
import { bridgedComposerActions, composerSnapshotOf, composerThreadOf } from "./bridgedComposer";

type Bridge = Pick<PluginRuntimeClient, "post" | "request" | "onComposerUpdate">;

/**
 * The registry as this mount may draw it: only the admitted releases' parts of the mounted kind.
 * Decorators, replacements and layouts wrap the host's whole composer, which stays native.
 */
export function admittedComposerParts(
  registry: ComposerUiRegistry,
  mount: Pick<ComposerSurfaceMount, "part" | "admitted">,
): ComposerUiRegistry {
  const admitted = (entry: { readonly pluginId: string; readonly releaseId: string }) =>
    mount.admitted.some(
      (release) => release.pluginId === entry.pluginId && release.releaseId === entry.releaseId,
    );
  let source: ComposerUiRegistrySnapshot | null = null;
  let view: ComposerUiRegistrySnapshot | null = null;
  const getSnapshot = () => {
    const next = registry.getSnapshot();
    if (next !== source || view === null) {
      source = next;
      view = Object.freeze({
        ...next,
        decorators: [],
        replacement: null,
        layout: null,
        toolbar: mount.part === "toolbar" ? next.toolbar.filter(admitted) : [],
        editor:
          mount.part === "editor" && next.editor && admitted(next.editor) ? next.editor : null,
      });
    }
    return view;
  };
  return Object.freeze({ ...registry, getSnapshot });
}

/**
 * A plugin's toolbar, or its editor as the active editor, drawn by plugin-api's own composer
 * renderer over the native draft. The page keeps no draft of its own: each edit goes to the
 * host, and the host sends back every change of the draft, from the page or anywhere else.
 */
export function ComposerSurfaceRuntime(props: {
  readonly bridge: Bridge;
  readonly mount: ComposerSurfaceMount;
  readonly registry: ComposerUiRegistry;
  readonly locale: string;
}) {
  const { bridge, mount } = props;
  // The draft the page last heard, which the actions check before they ask the host.
  const [latest] = useState(() => ({
    current: { composer: mount.composer, thread: mount.thread },
  }));
  const [host] = useState(() =>
    createComposerController(
      composerSnapshotOf(mount.scope, mount.composer),
      bridgedComposerActions(
        () => latest.current,
        (request) => {
          void request();
          return true;
        },
        bridge,
      ),
      undefined,
      composerThreadOf(mount.thread),
    ),
  );
  const [registry] = useState(() => admittedComposerParts(props.registry, mount));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native host sends each change of its draft
  useEffect(
    () =>
      bridge.onComposerUpdate((update) => {
        latest.current = { composer: update.composer, thread: update.thread };
        host.publish(composerSnapshotOf(mount.scope, update.composer));
        host.publishThread(composerThreadOf(update.thread));
      }),
    [bridge, host, latest, mount.scope],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native host sizes the page to the part it draws
  useEffect(() => {
    const root = document.getElementById("t3-plugin-runtime");
    if (!root) return;
    const report = () => bridge.post({ _tag: "size", height: Math.ceil(root.scrollHeight) });
    report();
    return observeResize(root, report);
  }, [bridge]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a page that leaves stops editing the draft
  useEffect(() => host.dispose, [host]);
  return (
    <ComposerExtensionSurface
      registry={registry}
      controller={host.controller}
      ActionButton={ComposerExtensionActionButton}
      locale={props.locale}
      {...(mount.part === "editor" ? { surface: "editor" as const } : {})}
    >
      {mount.part === "editor" ? <DraftEditor /> : null}
    </ComposerExtensionSurface>
  );
}

/**
 * The editor a plugin's editor wraps or falls back to: the native draft as plain text. Typing
 * shows at once; the host's echo of each edit is skipped, and any other change of the draft,
 * such as a restore, replaces the text.
 */
function DraftEditor() {
  const gt = useGT();
  const { snapshot, actions } = useComposerController();
  const [text, setText] = useState(snapshot.text);
  const sent = useRef<string[]>([]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- adopts draft changes the native host made, not echoes of this editor's own edits
  useEffect(() => {
    const echo = sent.current.indexOf(snapshot.text);
    if (echo >= 0) {
      sent.current = sent.current.slice(echo + 1);
      return;
    }
    sent.current = [];
    setText(snapshot.text);
  }, [snapshot.text]);
  return (
    <textarea
      aria-label={gt`Message`}
      className="min-h-20 w-full resize-none bg-transparent p-3 text-base text-foreground outline-none"
      value={text}
      disabled={!snapshot.canEdit}
      onChange={(event) => {
        const next = event.target.value;
        setText(next);
        if (actions.replaceText(next) !== false) sent.current.push(next);
      }}
    />
  );
}
