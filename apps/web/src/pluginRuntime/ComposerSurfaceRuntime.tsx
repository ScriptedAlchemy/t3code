import type { PluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import type { ComposerSurfaceMount } from "@t3tools/client-runtime/pluginRuntime/protocol";
import { ComposerExtensionSurface, createComposerController } from "@t3tools/plugin-api/ui";
import type { ComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { useEffect, useState } from "react";

import { ComposerExtensionActionButton } from "../components/chat/ComposerExtensionSurface";
import { observeResize } from "../lib/observeResize";
import { bridgedComposerActions, composerSnapshotOf, composerThreadOf } from "./bridgedComposer";
import { HostComposerEditor, HostEditorCapabilitiesContext } from "./HostComposerEditor";
import { admittedComposerParts, MOUNT_PARTS } from "./composerPartViews";
import { HostComposition } from "./HostComposition";

type Bridge = Pick<PluginRuntimeClient, "post" | "request" | "onComposerUpdate">;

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
  const [registry] = useState(() =>
    admittedComposerParts(props.registry, mount.admitted, MOUNT_PARTS[mount.part]),
  );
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
  const surface =
    mount.part === "composer" ? (
      <HostComposition
        registry={props.registry}
        mount={mount}
        controller={host.controller}
        locale={props.locale}
        bridge={bridge}
      />
    ) : (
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
