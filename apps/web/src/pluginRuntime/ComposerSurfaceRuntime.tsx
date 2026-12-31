import type { PluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import type { ComposerSurfaceMount } from "@t3tools/client-runtime/pluginRuntime/protocol";
import { ComposerExtensionSurface, createComposerController } from "@t3tools/plugin-api/ui";
import type {
  ComposerUiRegistry,
  ComposerUiRegistrySnapshot,
} from "@t3tools/plugin-api/ui-registry";
import { useEffect, useState } from "react";

import { ComposerExtensionActionButton } from "../components/chat/ComposerExtensionSurface";
import { observeResize } from "../lib/observeResize";
import { bridgedComposerActions, composerSnapshotOf, composerThreadOf } from "./bridgedComposer";
import { HostComposerEditor, HostEditorCapabilitiesContext } from "./HostComposerEditor";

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
  const [editorState, setEditorState] = useState(mount.editor);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native host sends each change of its draft
  useEffect(
    () =>
      bridge.onComposerUpdate((update) => {
        latest.current = { composer: update.composer, thread: update.thread };
        if (update.editor !== null) setEditorState(update.editor);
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
  const surface = (
    <ComposerExtensionSurface
      registry={registry}
      controller={host.controller}
      ActionButton={ComposerExtensionActionButton}
      locale={props.locale}
      {...(mount.part === "editor" ? { surface: "editor" as const } : {})}
    >
      {mount.part === "editor" ? <HostComposerEditor /> : null}
    </ComposerExtensionSurface>
  );
  if (editorState === null) return surface;
  return (
    <HostEditorCapabilitiesContext
      value={{
        state: editorState,
        select: (selection) => void bridge.request("composer.select", selection),
      }}
    >
      {surface}
    </HostEditorCapabilitiesContext>
  );
}
