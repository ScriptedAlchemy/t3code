import { useAtomValue } from "@effect/atom-react";
import type { PluginScreen } from "@t3tools/client-runtime/pluginCatalog/screens";
import { bindProjectAccess } from "@t3tools/client-runtime/pluginRuntime/projectNavigation";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PluginScreenRuntimeRequest } from "@t3tools/contracts/pluginScreens";
import type { ServerConfig } from "@t3tools/contracts/server";
import { useGT } from "gt-react";
import { useLayoutEffect, useRef, useState } from "react";

import { watchTyping } from "~/lib/editableFocus";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProjects } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { revealThreadPopout, threadPopoutWindow } from "~/threadPopoutStore";
import { createPageRequestAction } from "../plugins/pluginPageActions";
import { loadRequestThread, type PluginRequestView } from "../plugins/PluginRequestDialog";
import { createRuntimeRequestFocusPort } from "../plugins/workspaceFocusPort";
import {
  readRuntimeRequestSession,
  workspaceRuntimeRequestGeneration,
} from "../plugins/workspaceRuntimeRequests";
import { toastManager } from "../ui/toast";

/**
 * The dialog can open over a chat, and the app's focus service would look for the request in that
 * chat's conversation. The selector already names the thread and the request.
 */
const focusPort = createRuntimeRequestFocusPort({
  request: ({ selector }, doc = document) => {
    if (selector === undefined) return undefined;
    const focus = () => {
      const request = doc.querySelector<HTMLElement>(selector);
      if (request === null) return false;
      request.focus({ preventScroll: true });
      request.scrollIntoView({ block: "nearest" });
      return true;
    };
    if (focus()) return undefined;
    const rendered = new MutationObserver(() => {
      if (focus()) rendered.disconnect();
    });
    rendered.observe(doc.body, { childList: true, subtree: true });
    return () => rendered.disconnect();
  },
});

/**
 * Opens a pending request a plugin screen names, in T3's own dialog over the screen. It is checked
 * as a panel's is when the panel's own thread does not hold it: this release runs here and may read
 * the project's threads, the project is listed, the thread is in it and the request still waits.
 */
export function usePluginScreenRequest(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly source: PluginScreen["source"];
}): {
  /** Null while this screen cannot open any request, so its rows stay ordinary links. */
  readonly open: ((request: PluginScreenRuntimeRequest) => Promise<void>) | null;
  readonly shown: PluginRequestView | null;
} {
  const gt = useGT();
  // The screen can be open in a thread's pop-out window.
  const view = useOwnerWindow();
  const { environmentId, source } = input;
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const runs = (config: ServerConfig | null) =>
    workspaceRuntimeRequestGeneration(config, { environmentId }, source) === source.generation &&
    config?.featurePlugins?.find(({ pluginId }) => pluginId === source.pluginId)
      ?.projectExecutionEvidence !== undefined;
  const running = useAtomValue(configAtom, runs);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const [shown, setShown] = useState<PluginRequestView | null>(null);
  const shownRef = useRef<PluginRequestView | null>(null);
  const show = (next: PluginRequestView | null) => {
    shownRef.current = next;
    setShown(next);
  };
  const navigation = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends a request still being looked up when its screen goes away
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      navigation.current?.abort();
    };
  }, []);

  const open = async (request: PluginScreenRuntimeRequest) => {
    const invoker = view.document.activeElement as HTMLElement | null;
    const unavailable = () => toastManager.add({ type: "error", title: gt`Unavailable` });
    const session = readRuntimeRequestSession(environmentId);
    const access = bindProjectAccess({
      environmentId,
      entry: source,
      readProjects,
      isCurrent: () => mounted.current,
      subscribeChanges: () => () => undefined,
    });
    access.mount();
    const projectId = request.projectId ?? input.projectId;
    const project = projectId === null ? null : access.admitProject(projectId);
    if (session === null || project?.status !== "admitted") return void unavailable();
    const hostIsCurrent = () =>
      readRuntimeRequestSession(environmentId) === session &&
      runs(appAtomRegistry.get(configAtom)) &&
      project.isCurrent();
    const typing = watchTyping(view.document);
    // Claimed before the viewer loads, so a later row replaces this one.
    navigation.current?.abort();
    const loading = new AbortController();
    navigation.current = loading;
    let opened: PluginRequestView | null = null;
    const openRequest = createPageRequestAction({
      environmentId,
      projectId: project.projectId,
      keepsPage: true,
      entry: source,
      generation: source.generation,
      view,
      navigation: () => navigation,
      // The screen outlives the request here, so its own navigation already ends the focus.
      startFocus: () => ({ signal: new AbortController().signal, finish: () => undefined }),
      hostIsCurrent,
      canRead: () => readEnvironmentScope(environmentId, AuthOrchestrationReadScope),
      pageIsCurrent: () => mounted.current,
      readSession: () => readRuntimeRequestSession(environmentId),
      threadRoute: (target) => {
        const loaded = Promise.withResolvers<void>();
        const dialog: PluginRequestView = {
          target,
          projectId: project.projectId,
          pageProjectId: input.projectId ?? project.projectId,
          invoker,
          isCurrent: () => mounted.current && hostIsCurrent(),
          onShown: loaded.resolve,
          close: () => {
            if (shownRef.current === dialog) show(null);
          },
        };
        return {
          reveal: () => {
            opened = dialog;
            if (!dialog.isCurrent()) return;
            show(dialog);
            return loaded.promise;
          },
          atOrigin: () => opened === null,
          isCurrent: () => shownRef.current === dialog && dialog.isCurrent(),
          back: dialog.close,
        };
      },
      popout: threadPopoutWindow,
      revealPopout: revealThreadPopout,
      prepareThread: () => undefined,
      focus: focusPort,
      isTyping: typing.isTyping,
      // Every refusal is reported once, below.
      reportUnavailable: () => undefined,
    });
    try {
      await loadRequestThread();
      if (loading.signal.aborted) return;
      const result = await openRequest({ kind: "runtime-request", environmentId, ...request });
      if (result.status === "completed") return;
      (opened as PluginRequestView | null)?.close();
      if (result.status === "failed" || result.reason !== "inactive") unavailable();
    } catch {
      if (!loading.signal.aborted) unavailable();
    } finally {
      typing.stop();
    }
  };
  return { open: running && canRead ? open : null, shown };
}
