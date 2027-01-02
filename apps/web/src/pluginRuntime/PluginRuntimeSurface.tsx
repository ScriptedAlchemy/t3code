import type { PluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import { answerComposerIntent } from "@t3tools/client-runtime/pluginRuntime/composerIntent";
import { createDraftsPageRunner } from "@t3tools/client-runtime/pluginRuntime/composerDrafts";
import { serveSidebarCollection } from "@t3tools/client-runtime/pluginRuntime/sidebarCollection";
import {
  type BrowserMount,
  type BrowserViewData,
  type FilePreviewActionsComposedMount,
  type FilePreviewActionsMount,
  type FilePreviewMount,
  type CommandMount,
  type ComposerContextMount,
  type ComposerDraftsMount,
  type ComposerIntentMount,
  type HostViewData,
  PluginSettingState,
  type PluginRuntimeMount,
  type PullRequestCodeViewData,
  type PullRequestCodeViewMount,
  type SettingsPageMount,
  type SidebarCollectionMount,
  type ViewMount,
  type NavigationPageMount,
  type SearchMount,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import { FeatureClientProvider } from "@t3tools/plugin-api/feature-client";
import {
  BrowserExtensionSurface,
  createBrowserController,
  type BrowserActionResult,
  type BrowserSnapshot,
  PluginHostProvider,
  runUiCommand,
  type ComposerController,
  type PluginPageSettings,
  type PluginPageProps,
  type PullRequestCodeRevealResult,
  type PullRequestCodeViewProps,
  type PullRequestRead,
  type PullRequestRevisionFile,
  type UiViewIdentity,
  UiViewPreferencesProvider,
  UiViewSurface,
  useUiViewArrangement,
} from "@t3tools/plugin-api/ui";
import type { ComposerUiRegistry, RegisteredSettingsPage } from "@t3tools/plugin-api/ui-registry";
import * as Schema from "effect/Schema";
import { T } from "gt-react";
import {
  Component,
  useEffect,
  useLayoutEffect,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";

import {
  browserResultMessage,
  ExtensionActionButton,
} from "../components/preview/browserExtensionParts";
import ReadOnlySourcePreview from "../components/files/ReadOnlySourcePreview";
import { unavailableFeatureClient } from "../federation/unavailableFeatureClient";
import { observeResize } from "../lib/observeResize";
import { bridgedComposerActions, composerSnapshotOf, composerThreadOf } from "./bridgedComposer";
import { createBridgedFeatureClient } from "./bridgedFeatureClient";
import { answerContextMount } from "./contextRuntime";
import { admittedComposerParts, MOUNT_PARTS } from "./composerPartViews";
import { ComposerSurfaceRuntime } from "./ComposerSurfaceRuntime";
import { RowsRuntime } from "./RowsRuntime";
import { startRuntimeSearch } from "./runtimeSearch";
import { ScreenViewRuntime } from "./ScreenViewRuntime";
import { SettingsSectionRuntime } from "./SettingsSectionRuntime";
import { WorkspacePanelRuntime } from "./WorkspacePanelRuntime";
import { OriginalReporter } from "./OriginalReporter";
import { createBridgedViewPreferences } from "./bridgedViewPreferences";

type Bridge = Pick<
  PluginRuntimeClient,
  | "post"
  | "request"
  | "onUpdate"
  | "onCodeView"
  | "onSettings"
  | "onCollection"
  | "onQuery"
  | "onDraftsTick"
  | "onDraftsRewind"
  | "onBrowser"
  | "onViewPreferences"
  | "onComposerUpdate"
  | "onActivity"
  | "onView"
  | "onOriginalHeight"
  | "onSectionBody"
  | "onRows"
>;

/** Reports a render failure to the host instead of leaving a blank page. */
class Boundary extends Component<{ readonly bridge: Bridge; readonly children: ReactNode }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch() {
    this.props.bridge.post({ _tag: "failed", reason: "crashed" });
  }
  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

function Mounted(props: { readonly bridge: Bridge; readonly children: ReactNode }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the native host the plugin rendered, once
  useLayoutEffect(() => props.bridge.post({ _tag: "mounted" }), [props.bridge]);
  return props.children;
}

function Unavailable(props: { readonly bridge: Bridge }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the native host this server does not run the contribution
  useLayoutEffect(
    () => props.bridge.post({ _tag: "failed", reason: "unavailable" }),
    [props.bridge],
  );
  return null;
}

export function PluginRuntimeSurface(props: {
  readonly bridge: Bridge;
  readonly mount: PluginRuntimeMount;
  readonly registry: ComposerUiRegistry;
  readonly locale: string;
}) {
  const snapshot = props.registry.getSnapshot();
  const { mount } = props;
  switch (mount.surface) {
    case "pull-request.code-view": {
      const view = snapshot.pullRequestCodeViews.find(({ id }) => id === mount.contributionId);
      if (!view) return <Unavailable bridge={props.bridge} />;
      return (
        <Boundary bridge={props.bridge}>
          <Mounted bridge={props.bridge}>
            <CodeViewRuntime bridge={props.bridge} mount={mount} Component={view.Component} />
          </Mounted>
        </Boundary>
      );
    }
    case "sidebar.collection":
      return (
        <Boundary bridge={props.bridge}>
          <Mounted bridge={props.bridge}>
            <SidebarCollectionRuntime
              bridge={props.bridge}
              mount={mount}
              registry={props.registry}
            />
          </Mounted>
        </Boundary>
      );
    case "command":
      return <CommandRuntime bridge={props.bridge} mount={mount} registry={props.registry} />;
    case "composer.intent":
      return <IntentRuntime bridge={props.bridge} mount={mount} registry={props.registry} />;
    case "composer.context":
      return <ContextRuntime bridge={props.bridge} mount={mount} registry={props.registry} />;
    case "composer.drafts":
      return <DraftsRuntime bridge={props.bridge} mount={mount} registry={props.registry} />;
    case "composer.surface": {
      // Nothing admitted to draw: the native composer keeps its own editor and controls.
      const parts = admittedComposerParts(
        props.registry,
        mount.admitted,
        MOUNT_PARTS[mount.part],
      ).getSnapshot();
      if (
        parts.toolbar.length === 0 &&
        parts.editor === null &&
        parts.decorators.length === 0 &&
        parts.replacement === null &&
        parts.layout === null
      )
        return <Unavailable bridge={props.bridge} />;
      return (
        <Boundary bridge={props.bridge}>
          <Mounted bridge={props.bridge}>
            <ComposerSurfaceRuntime
              bridge={props.bridge}
              mount={mount}
              registry={props.registry}
              locale={props.locale}
            />
          </Mounted>
        </Boundary>
      );
    }
    case "file.preview": {
      // Exactly the decorators and replacement the host listed, from the releases it listed them
      // from. A replacement counts only when it is the selected one, as on web. When none of them
      // would draw here, the host keeps its native preview.
      const listed = new Set(
        mount.views.map((view) => `${view.contributionId}@${view.pluginId}@${view.releaseId}`),
      );
      const allowed = (view: { id: string; pluginId: string; releaseId: string }) =>
        listed.has(`${view.id}@${view.pluginId}@${view.releaseId}`);
      if (
        !snapshot.views.some(
          (view) =>
            view.surface === "file.preview" &&
            (view.kind === "view.decorator" ||
              (view.kind === "view.replacement" && view.selected)) &&
            allowed(view),
        )
      )
        return <Unavailable bridge={props.bridge} />;
      return (
        <Boundary bridge={props.bridge}>
          <Mounted bridge={props.bridge}>
            <FilePreviewRuntime
              bridge={props.bridge}
              mount={mount}
              registry={props.registry}
              locale={props.locale}
              allowView={allowed}
            />
          </Mounted>
        </Boundary>
      );
    }
    case "file.preview.actions": {
      // A file's actions with the views that wrap or replace them, as web's actions strip draws
      // them: exactly the listed views, while one of them still wraps or replaces the actions.
      const listed = new Set(
        mount.views.map((view) => `${view.contributionId}@${view.pluginId}@${view.releaseId}`),
      );
      const allowed = (view: { id: string; pluginId: string; releaseId: string }) =>
        listed.has(`${view.id}@${view.pluginId}@${view.releaseId}`);
      if (
        !snapshot.views.some(
          (view) =>
            view.surface === "file.preview.actions" &&
            (view.kind === "view.decorator" ||
              (view.kind === "view.replacement" && view.selected)) &&
            allowed(view),
        )
      )
        return <Unavailable bridge={props.bridge} />;
      return (
        <Boundary bridge={props.bridge}>
          <Mounted bridge={props.bridge}>
            <FilePreviewActionsComposed
              bridge={props.bridge}
              mount={mount}
              registry={props.registry}
              locale={props.locale}
              allowView={allowed}
            />
          </Mounted>
        </Boundary>
      );
    }
    case "view": {
      if (mount.view === "settings.section")
        return (
          <Boundary bridge={props.bridge}>
            <Mounted bridge={props.bridge}>
              <SettingsSectionRuntime
                bridge={props.bridge}
                mount={mount}
                registry={props.registry}
                locale={props.locale}
              />
            </Mounted>
          </Boundary>
        );
      // Host views the native client draws itself, with the plugin views around them here.
      if (mount.view === "thread.linked-items" || mount.view === "thread.details")
        return (
          <Boundary bridge={props.bridge}>
            <Mounted bridge={props.bridge}>
              <ViewRuntime
                bridge={props.bridge}
                mount={mount}
                registry={props.registry}
                locale={props.locale}
              />
            </Mounted>
          </Boundary>
        );
      const { selection } = mount;
      // The page renders exactly the contribution the user chose, from the release it was
      // listed from. A reloaded or replaced release reports itself unavailable instead.
      const view = snapshot.views.find(
        (entry) =>
          entry.id === selection.contributionId &&
          entry.pluginId === selection.pluginId &&
          entry.releaseId === selection.releaseId &&
          entry.kind === "view.contribution" &&
          entry.surface === mount.view,
      );
      if (!view) return <Unavailable bridge={props.bridge} />;
      return (
        <Boundary bridge={props.bridge}>
          <Mounted bridge={props.bridge}>
            <FilePreviewActions
              bridge={props.bridge}
              mount={mount}
              registry={props.registry}
              locale={props.locale}
            />
          </Mounted>
        </Boundary>
      );
    }
    case "settings.page": {
      const page = snapshot.settingsPages.find(({ id }) => id === mount.contributionId);
      if (!page) return <Unavailable bridge={props.bridge} />;
      return (
        <Boundary bridge={props.bridge}>
          <Mounted bridge={props.bridge}>
            <SettingsPage bridge={props.bridge} mount={mount} page={page} />
          </Mounted>
        </Boundary>
      );
    }
    case "navigation.page": {
      const page = snapshot.pages.find(
        ({ id, kind }) => id === mount.contributionId && kind === "navigation.page",
      );
      if (!page) return <Unavailable bridge={props.bridge} />;
      return (
        <Boundary bridge={props.bridge}>
          <Mounted bridge={props.bridge}>
            <NavigationPageReads bridge={props.bridge} mount={mount}>
              <NavigationPage bridge={props.bridge} mount={mount} Page={page.Component} />
            </NavigationPageReads>
          </Mounted>
        </Boundary>
      );
    }
    case "workspace.panel": {
      // The panel renders from exactly the admitted release it was listed from.
      const panel = snapshot.workspacePanels.find(
        (entry) =>
          entry.id === mount.contributionId &&
          entry.pluginId === mount.release.pluginId &&
          entry.releaseId === mount.release.releaseId,
      );
      if (!panel) return <Unavailable bridge={props.bridge} />;
      return (
        <Boundary bridge={props.bridge}>
          <Mounted bridge={props.bridge}>
            <WorkspacePanelRuntime
              bridge={props.bridge}
              mount={mount}
              registry={props.registry}
              fallback={<Unavailable bridge={props.bridge} />}
            />
          </Mounted>
        </Boundary>
      );
    }
    case "screen.view": {
      // The view renders from exactly the admitted release its screen was listed from.
      const view = snapshot.screenViews.find(
        (entry) =>
          entry.id === mount.contributionId &&
          entry.pluginId === mount.release.pluginId &&
          entry.releaseId === mount.release.releaseId,
      );
      if (!view) return <Unavailable bridge={props.bridge} />;
      return (
        <Boundary bridge={props.bridge}>
          <Mounted bridge={props.bridge}>
            <ScreenViewRuntime bridge={props.bridge} mount={mount} View={view.Component} />
          </Mounted>
        </Boundary>
      );
    }
    case "search.source":
      return (
        <Mounted bridge={props.bridge}>
          <SearchRuntime bridge={props.bridge} mount={mount} registry={props.registry} />
        </Mounted>
      );
    case "browser":
      return (
        <Boundary bridge={props.bridge}>
          <Mounted bridge={props.bridge}>
            <BrowserRuntime
              bridge={props.bridge}
              mount={mount}
              registry={props.registry}
              locale={props.locale}
            />
          </Mounted>
        </Boundary>
      );
    case "rows":
      return (
        <Boundary bridge={props.bridge}>
          <Mounted bridge={props.bridge}>
            <RowsRuntime
              bridge={props.bridge}
              mount={mount}
              registry={props.registry}
              locale={props.locale}
            />
          </Mounted>
        </Boundary>
      );
  }
}

const BrowserActionAnswer = Schema.Union([
  Schema.Struct({ status: Schema.Literal("dispatched") }),
  Schema.Struct({ status: Schema.Literal("failed") }),
  Schema.Struct({
    status: Schema.Literal("refused"),
    reason: Schema.Literals([
      "inactive",
      "stale-target",
      "navigation-policy",
      "permission-denied",
      "not-controlling",
      "unavailable",
      "invalid-url",
    ]),
  }),
]);
const decodeBrowserAnswer = Schema.decodeUnknownOption(BrowserActionAnswer);

/** The host's answer as plugin-api reports it; a bridge refusal is the action being unavailable. */
async function browserAction(answer: Promise<unknown>): Promise<BrowserActionResult> {
  const result = decodeBrowserAnswer(await answer);
  return result._tag === "Some" ? result.value : { status: "refused", reason: "unavailable" };
}

/** A browser mount's tab as plugin-api's controller describes it; the target never changes. */
function browserSnapshot(mount: BrowserMount, data: BrowserViewData): BrowserSnapshot {
  return {
    ...data,
    target: {
      environmentId: mount.scope.environmentId,
      threadId: mount.scope.threadId,
      tabId: mount.target.tabId,
      generation: mount.target.generation,
    },
  };
}

/**
 * A thread browser tab's extensions, as web's preview toolbar renders them: the toolbar, then the
 * menu items and panels the native host has no room for in its own bar. Only admitted releases
 * render, and every action goes back through the host, which checks it again.
 */
function BrowserRuntime(props: {
  readonly bridge: Bridge;
  readonly mount: BrowserMount;
  readonly registry: ComposerUiRegistry;
  readonly locale: string;
}) {
  const { bridge, mount } = props;
  const [owner] = useState(() =>
    createBrowserController(browserSnapshot(mount, mount.data), {
      navigate: (url, signal) => browserAction(bridge.request("browser.navigate", { url }, signal)),
      reload: (signal) => browserAction(bridge.request("browser.reload", {}, signal)),
    }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native host sends what its tab now shows and allows
  useEffect(
    () => bridge.onBrowser((data) => owner.publish(browserSnapshot(mount, data))),
    [bridge, owner, mount],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the controller's lifetime, including Strict Mode remounts
  useLayoutEffect(() => {
    owner.resume();
    return owner.dispose;
  }, [owner]);
  const [result, setResult] = useState<BrowserActionResult | null>(null);
  const admitted = new Set(
    mount.admitted.map(({ pluginId, releaseId }) => `${pluginId}@${releaseId}`),
  );
  const shared = {
    registry: props.registry,
    controller: owner.controller,
    locale: props.locale,
    ActionButton: ExtensionActionButton,
    allowEntry: (entry: { readonly pluginId: string; readonly releaseId: string }) =>
      admitted.has(`${entry.pluginId}@${entry.releaseId}`),
    onResult: (next: BrowserActionResult) => setResult(next),
  };
  return (
    <FeatureClientProvider client={unavailableFeatureClient}>
      <div className="flex min-h-dvh min-w-0 flex-col gap-2 bg-background p-2">
        <div className="flex flex-wrap items-center gap-1">
          <BrowserExtensionSurface {...shared} />
        </div>
        <div className="flex flex-col items-stretch">
          <BrowserExtensionSurface {...shared} surface="browserMenu" />
        </div>
        <BrowserExtensionSurface {...shared} surface="browserPanels" />
        {result !== null ? (
          <span role="status" className="min-w-0 wrap-anywhere text-xs text-muted-foreground">
            {browserResultMessage(result)}
          </span>
        ) : null}
      </div>
    </FeatureClientProvider>
  );
}

/**
 * A saved file inside the plugin views that decorate or replace its preview, around web's own
 * source viewer. The page fills the native view and does not scroll; the viewer is the only
 * scroller, as in the web file panel.
 */
function FilePreviewRuntime(props: {
  readonly bridge: Bridge;
  readonly mount: FilePreviewMount;
  readonly registry: ComposerUiRegistry;
  readonly locale: string;
  readonly allowView: (view: { id: string; pluginId: string; releaseId: string }) => boolean;
}) {
  const { bridge, mount } = props;
  const [client] = useState(() =>
    mount.feature ? createBridgedFeatureClient(bridge, mount.feature) : unavailableFeatureClient,
  );
  return (
    <div className="flex h-dvh min-h-0 flex-col overflow-hidden bg-background">
      <FeatureClientProvider client={client}>
        <UiViewSurface
          registry={props.registry}
          surface="file.preview"
          scope={mount.scope}
          data={mount.data}
          locale={props.locale}
          allowView={props.allowView}
        >
          <ReadOnlySourcePreview
            name={mount.data.path}
            text={mount.data.text}
            // The host quotes the named lines from its own read; the page never sends their text.
            {...(mount.canQuote
              ? {
                  onQuoteSelection: ({ startLine, endLine }) =>
                    bridge.post({ _tag: "quote", startLine, endLine }),
                }
              : {})}
          />
        </UiViewSurface>
      </FeatureClientProvider>
    </div>
  );
}

/**
 * A saved file's actions inside the views that decorate or replace them. Web draws no built-in
 * actions, so they wrap nothing and the listed contributions render inline, as in its strip.
 */
function FilePreviewActionsComposed(props: {
  readonly bridge: Bridge;
  readonly mount: FilePreviewActionsComposedMount;
  readonly registry: ComposerUiRegistry;
  readonly locale: string;
  readonly allowView: (view: { id: string; pluginId: string; releaseId: string }) => boolean;
}) {
  const { bridge, mount } = props;
  const [client] = useState(() =>
    mount.feature ? createBridgedFeatureClient(bridge, mount.feature) : unavailableFeatureClient,
  );
  return (
    <div className="p-3">
      <FeatureClientProvider client={client}>
        <UiViewSurface
          registry={props.registry}
          surface="file.preview.actions"
          scope={mount.scope}
          data={mount.data}
          locale={props.locale}
          allowView={props.allowView}
        />
      </FeatureClientProvider>
    </div>
  );
}

/**
 * One plugin's view of a saved file, over the text the host read: its actions, or its
 * contribution to the file preview. A changed file remounts.
 */
function FilePreviewActions(props: {
  readonly bridge: Bridge;
  readonly mount: FilePreviewActionsMount;
  readonly registry: ComposerUiRegistry;
  readonly locale: string;
}) {
  const { bridge, mount } = props;
  const [client] = useState(() =>
    mount.feature ? createBridgedFeatureClient(bridge, mount.feature) : unavailableFeatureClient,
  );
  // The preview's views receive the web preview's data, without the actions' workspace revision.
  const { workspaceRevision: _, ...previewData } = mount.data;
  return (
    <div className="p-3">
      <FeatureClientProvider client={client}>
        <UiViewSurface
          registry={props.registry}
          surface={mount.view}
          scope={mount.scope}
          data={mount.view === "file.preview" ? previewData : mount.data}
          locale={props.locale}
          contributionsOnly
          allowView={(view) =>
            view.id === mount.selection.contributionId &&
            view.pluginId === mount.selection.pluginId &&
            view.releaseId === mount.selection.releaseId
          }
        />
      </FeatureClientProvider>
    </div>
  );
}

/**
 * Runs one plugin command headless, as web's palette does, against the native composer the host
 * named. Composer edits go to the host, which applies each only while the draft is still at the
 * revision the command saw; the result is reported once every edit has been answered.
 */
/** Answers one use of the admitted releases' context codecs, headless. */
/**
 * Runs an environment's draft versions with its selected composer.drafts history, headless. The
 * page refuses unless that history is the admitted release's, and stops once it no longer is.
 */
function DraftsRuntime(props: {
  readonly bridge: Bridge;
  readonly mount: ComposerDraftsMount;
  readonly registry: ComposerUiRegistry;
}) {
  const { bridge, mount, registry } = props;
  // A layout effect, so the listener exists before `mounted` tells the host to send steps.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for the native host's draft steps for as long as the page is mounted
  useLayoutEffect(() => {
    // The registry's own choice, as web's composer uses it, if this environment admits it.
    const selected = registry.getSnapshot().draftHistoryOwner;
    const owns = () => {
      const owner = registry.getSnapshot().draftHistoryOwner;
      return (
        owner !== null &&
        owner.pluginId === selected?.pluginId &&
        owner.releaseId === selected.releaseId &&
        mount.admitted.some(
          (release) => release.pluginId === owner.pluginId && release.releaseId === owner.releaseId,
        )
      );
    };
    if (selected === null || !owns()) {
      bridge.post({ _tag: "failed", reason: "unavailable" });
      return;
    }
    const runner = createDraftsPageRunner(
      () => {
        const history = registry.getSnapshot().draftHistory;
        if (!owns() || history === null) throw new Error("The composer.drafts history changed.");
        return history;
      },
      selected,
      {
        askDelivery: async (id) => (await bridge.request("drafts.askDelivery", { id })) === true,
        settle: (id, arrived) => bridge.post({ _tag: "draftsSettle", id, arrived }),
        rewindPutBack: async (copy) => {
          const error = await bridge.request("drafts.rewindPutBack", copy);
          return typeof error === "string" ? error : null;
        },
        rewindDiscard: async (copy) => {
          await bridge.request("drafts.rewindDiscard", copy);
        },
      },
    );
    const stopRewind = bridge.onDraftsRewind(({ seq, request }) => {
      void runner.rewind(request).then(
        (answer) =>
          bridge.post({
            _tag: "draftsRewindResult",
            seq,
            owner: { pluginId: selected.pluginId, releaseId: selected.releaseId },
            ...answer,
          }),
        // A history that throws, or one replaced under the page, decides nothing more.
        () => bridge.post({ _tag: "failed", reason: "crashed" }),
      );
    });
    const stop = bridge.onDraftsTick(({ _tag: _ignored, ...tick }) => {
      try {
        bridge.post({ _tag: "draftsResult", ...runner.step(tick) });
      } catch {
        // A history that throws, or one replaced under the page, decides nothing more.
        bridge.post({ _tag: "failed", reason: "crashed" });
      }
    });
    bridge.post({ _tag: "mounted" });
    return () => {
      stop();
      stopRewind();
    };
  }, [bridge, mount, registry]);
  return null;
}

function ContextRuntime(props: {
  readonly bridge: Bridge;
  readonly mount: ComposerContextMount;
  readonly registry: ComposerUiRegistry;
}) {
  const { bridge, mount, registry } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- answers the native host's codec request once
  useEffect(() => {
    bridge.post({ _tag: "mounted" });
    void answerContextMount(bridge, mount, registry).then((result) =>
      bridge.post({ _tag: "contextResult", result }),
    );
  }, [bridge, mount, registry]);
  return null;
}

/** Answers one send with the admitted releases' composer intent hooks, headless. */
function IntentRuntime(props: {
  readonly bridge: Bridge;
  readonly mount: ComposerIntentMount;
  readonly registry: ComposerUiRegistry;
}) {
  const { bridge, mount, registry } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- answers the native host's send once
  useEffect(() => {
    const result = answerComposerIntent(registry, mount);
    if (result === "failed") {
      bridge.post({ _tag: "failed", reason: "crashed" });
      return;
    }
    bridge.post({ _tag: "mounted" });
    bridge.post({ _tag: "intentResult", result });
  }, [bridge, mount, registry]);
  return null;
}

function CommandRuntime(props: {
  readonly bridge: Bridge;
  readonly mount: CommandMount;
  readonly registry: ComposerUiRegistry;
}) {
  const { bridge, mount, registry } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs the command once and tells the native host how it ended
  useEffect(() => {
    const admitted = new Set(
      mount.admitted.map(({ pluginId, releaseId }) => `${pluginId}@${releaseId}`),
    );
    const command = registry
      .getSnapshot()
      .commands.find(
        (entry) =>
          entry.id === mount.contributionId && admitted.has(`${entry.pluginId}@${entry.releaseId}`),
      );
    if (!command) {
      bridge.post({ _tag: "failed", reason: "unavailable" });
      return;
    }
    bridge.post({ _tag: "mounted" });
    const edits: Promise<unknown>[] = [];
    const edit = (request: () => Promise<unknown>) => {
      edits.push(request());
      return true;
    };
    const composer = mount.composer && commandComposer(mount, mount.composer, edit, bridge);
    const scope = {
      environmentId: mount.scope.environmentId,
      ...(mount.scope.projectId ? { projectId: mount.scope.projectId } : {}),
      ...(mount.scope.threadId ? { threadId: mount.scope.threadId } : {}),
    };
    let current = true;
    void runUiCommand(command, scope, composer ?? undefined, () => current)
      .then(async (result) => {
        await Promise.all(edits);
        return result;
      })
      .then((result) => bridge.post({ _tag: "commandResult", result }));
    return () => {
      current = false;
    };
  }, [bridge, mount, registry]);
  return null;
}

function commandComposer(
  mount: CommandMount,
  composer: NonNullable<CommandMount["composer"]>,
  edit: (request: () => Promise<unknown>) => boolean,
  bridge: Bridge,
): ComposerController {
  const snapshot = composerSnapshotOf(mount.scope, composer);
  const thread = composerThreadOf(mount.thread);
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    thread: { getSnapshot: () => thread, subscribe: () => () => {} },
    actions: bridgedComposerActions(() => ({ composer, thread: mount.thread }), edit, bridge),
  };
}

/** Draws nothing: answers each revision of the native host's threads with what its admitted
 * sidebar collection policies ask of them. */
function SidebarCollectionRuntime(props: {
  readonly bridge: Bridge;
  readonly mount: SidebarCollectionMount;
  readonly registry: ComposerUiRegistry;
}) {
  const { bridge, mount, registry } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- answers the native host's threads as it sends them
  useEffect(
    () => serveSidebarCollection(bridge, mount, () => registry.getSnapshot().sidebarCollections),
    [bridge, mount, registry],
  );
  return null;
}

/** A page reads its own plugin's operations when the host gave it a context, and nothing otherwise. */
function NavigationPageReads(props: {
  readonly bridge: Bridge;
  readonly mount: NavigationPageMount;
  readonly children: ReactNode;
}) {
  const { bridge, mount } = props;
  const [client] = useState(() =>
    mount.feature ? createBridgedFeatureClient(bridge, mount.feature) : unavailableFeatureClient,
  );
  return <FeatureClientProvider client={client}>{props.children}</FeatureClientProvider>;
}

/** Answers the host's queries with the admitted releases' search sources. It draws nothing: the
 * host shows the results natively. */
function SearchRuntime(props: {
  readonly bridge: Bridge;
  readonly mount: SearchMount;
  readonly registry: ComposerUiRegistry;
}) {
  const { bridge, mount, registry } = props;
  // A layout effect, so the listener exists before `Mounted` tells the host to send queries.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for the native host's queries; unmounting cancels the current one
  useLayoutEffect(() => startRuntimeSearch(bridge, mount, registry), [bridge, mount, registry]);
  return null;
}

/** The plugin views around a host view. The host draws the built-in view; this reports what the
 * plugins ask of its rows, and the page's height so the host can size it. */
function ViewRuntime(props: {
  readonly bridge: Bridge;
  readonly mount: ViewMount;
  readonly registry: ComposerUiRegistry;
  readonly locale: string;
}) {
  const { bridge, mount } = props;
  const [data, setData] = useState<HostViewData>(mount.data);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native host sends new data as the thread's links or details change
  useEffect(() => bridge.onUpdate(setData), [bridge]);
  const [preferences] = useState(() =>
    createBridgedViewPreferences(bridge, mount.preferences ?? {}),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the host keeps each plugin's saved choices; the page reads what it kept last
  useEffect(() => bridge.onViewPreferences(preferences.apply), [bridge, preferences]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native host sizes the page to its content
  useEffect(() => {
    const root = document.getElementById("t3-plugin-runtime");
    if (!root) return;
    const report = () => bridge.post({ _tag: "size", height: Math.ceil(root.scrollHeight) });
    report();
    return observeResize(root, report);
  }, [bridge]);
  const admitted = new Set(
    mount.admitted.map(({ pluginId, releaseId }) => `${pluginId}@${releaseId}`),
  );
  const [client] = useState(() =>
    mount.feature ? createBridgedFeatureClient(bridge, mount.feature) : unavailableFeatureClient,
  );
  const surface = {
    registry: props.registry,
    scope: mount.scope,
    locale: props.locale,
    allowView: (view: UiViewIdentity) => admitted.has(`${view.pluginId}@${view.releaseId}`),
  };
  return (
    <FeatureClientProvider client={client}>
      <UiViewPreferencesProvider value={preferences.source}>
        {mount.view === "thread.linked-items" ? (
          <UiViewSurface
            {...surface}
            surface="thread.linked-items"
            data={"items" in data ? data : mount.data}
          >
            <ArrangementReporter bridge={bridge} />
          </UiViewSurface>
        ) : (
          <UiViewSurface
            {...surface}
            surface="thread.details"
            data={"items" in data ? mount.data : data}
          >
            <OriginalReporter bridge={bridge} />
          </UiViewSurface>
        )}
      </UiViewPreferencesProvider>
    </FeatureClientProvider>
  );
}

/** Stands in for the built-in view the host draws natively. */
function ArrangementReporter(props: { readonly bridge: Bridge }) {
  const arrangement = useUiViewArrangement();
  const json = JSON.stringify(arrangement);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native host applies the arrangement to its own rows
  useEffect(() => {
    props.bridge.post({ _tag: "arrangement", arrangement: JSON.parse(json) });
  }, [props.bridge, json]);
  return null;
}

const decodeWritten = Schema.decodeUnknownOption(
  Schema.Struct({ ok: Schema.Literal(true), setting: PluginSettingState }),
);

/**
 * A plugin's settings page, as desktop draws it. The native client resolves, validates and saves its
 * values, sends what applies after a save from any client, answers its own release's reads in the
 * page's scope, and opens its plugin's other pages over it.
 */
function SettingsPage(props: {
  readonly bridge: Bridge;
  readonly mount: SettingsPageMount;
  readonly page: RegisteredSettingsPage;
}) {
  const { bridge, mount, page } = props;
  // What applies after each confirmed write, which a reset may hand back to a wider scope.
  const [values, setValues] = useState(mount.values);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native client sends saves from anywhere, as desktop reads its settings atom
  useEffect(() => bridge.onSettings(setValues), [bridge]);
  const [client] = useState(() =>
    mount.feature ? createBridgedFeatureClient(bridge, mount.feature) : unavailableFeatureClient,
  );
  const declared = (fieldId: string) => mount.fields.some((field) => field.id === fieldId);
  const write = async (fieldId: string, request: Promise<unknown>) => {
    const written = decodeWritten(await request);
    if (written._tag === "None") return false;
    setValues((current) => ({ ...current, [fieldId]: written.value.setting }));
    return true;
  };
  const settings: PluginPageSettings = {
    fields: mount.fields,
    get: (fieldId) => (declared(fieldId) ? (values[fieldId] ?? null) : null),
    set: (fieldId, value) =>
      declared(fieldId)
        ? write(fieldId, bridge.request("settings.set", { fieldId, value }))
        : Promise.resolve(false),
    reset: (fieldId) =>
      declared(fieldId)
        ? write(fieldId, bridge.request("settings.reset", { fieldId }))
        : Promise.resolve(false),
  };
  const scope = Object.freeze({
    environmentId: mount.scope.environmentId,
    ...(mount.scope.projectId !== null && { projectId: mount.scope.projectId }),
  });
  const openPluginView = async (qualifiedPageId: string) =>
    (await bridge.request("page.open", { pageId: qualifiedPageId })) === true;
  return (
    <FeatureClientProvider client={client}>
      {/* No settings controls: they read the signed-in session, which this page never holds. */}
      <PluginHostProvider surface={{ scope }}>
        <page.Component scope={scope} settings={settings} openPluginView={openPluginView} />
      </PluginHostProvider>
    </FeatureClientProvider>
  );
}

/**
 * A navigation page in the runtime. The native client owns the route, the back stack and the deep
 * link; the page reaches siblings only through `page.open`, which pushes them onto that stack.
 */
function NavigationPage(props: {
  readonly bridge: Bridge;
  readonly mount: NavigationPageMount;
  readonly Page: ComponentType<PluginPageProps>;
}) {
  const { bridge, mount, Page } = props;
  // One page per mount: the runtime page itself is replaced when the route changes.
  const [pageInstance] = useState(() => Object.freeze({}));
  const scope = Object.freeze({ ...mount.scope });
  const openPluginView = async (qualifiedPageId: string) =>
    (await bridge.request("page.open", { pageId: qualifiedPageId })) === true;
  return (
    // No settings controls: they read the signed-in session, which this page never holds.
    <PluginHostProvider surface={{ scope }}>
      <div className="flex min-h-dvh min-w-0 flex-col bg-background">
        <Page
          scope={scope}
          openPluginView={openPluginView}
          pageInstance={pageInstance}
          {...(mount.resultKey !== undefined && { resultKey: mount.resultKey })}
        />
      </div>
    </PluginHostProvider>
  );
}

/**
 * A plugin's code view over the review the native client has loaded. More files, a new grant or the
 * plugin's reads arriving reach it as new props, so what the reader selected in the view stays.
 */
function CodeViewRuntime(props: {
  readonly bridge: Bridge;
  readonly mount: PullRequestCodeViewMount;
  readonly Component: ComponentType<PullRequestCodeViewProps>;
}) {
  const { bridge, mount } = props;
  const [data, setData] = useState<PullRequestCodeViewData>(mount);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native client sends the review's data again as it loads more of it, as desktop re-renders its layout
  useEffect(() => bridge.onCodeView(setData), [bridge]);
  const reveal = (
    path: string,
    position?: { readonly side: "left" | "right"; readonly line: number },
    options?: { readonly pathSide: "left" | "right" },
  ) =>
    bridge.request("pullRequest.revealLocation", {
      path,
      ...(position ? { position } : {}),
      ...(options ? { pathSide: options.pathSide } : {}),
    }) as Promise<PullRequestCodeRevealResult>;
  const readRevisionFile = (path: string) =>
    bridge.request("pullRequest.readRevisionFile", { path }) as Promise<PullRequestRevisionFile>;
  const queryProjectCode: PullRequestRead = (input, signal) =>
    bridge.request("projectCode.query", { input }, signal) as ReturnType<PullRequestRead>;
  // The view's own feature client, as a page has one: the host checks each call again. It reads
  // and commands; the host opens no watch to a code view, so none is offered. It is made anew only
  // when the context the host gives changes, not for every new page of files.
  const featureKey = JSON.stringify(data.feature ?? null);
  const bridged = () => ({
    key: featureKey,
    features: data.feature
      ? {
          ...createBridgedFeatureClient(bridge, data.feature),
          subscriptionAvailability: unavailableFeatureClient.subscriptionAvailability,
          watch: unavailableFeatureClient.watch,
          projectCollectionAvailability: unavailableFeatureClient.projectCollectionAvailability,
          watchProjectCollection: unavailableFeatureClient.watchProjectCollection,
        }
      : unavailableFeatureClient,
  });
  const [own, setOwn] = useState(bridged);
  if (own.key !== featureKey) setOwn(bridged());
  const { featureContext } = data;
  const features = featureContext && {
    scope: featureContext.scope,
    operations: featureContext.operations.map((operation) => ({
      ...operation,
      read: (input: unknown, signal: AbortSignal) =>
        bridge.request("feature.read", { operation, input }, signal) as ReturnType<PullRequestRead>,
    })),
  };
  return (
    <FeatureClientProvider client={own.features}>
      <props.Component
        {...data.props}
        readRevisionFile={readRevisionFile}
        revealLocation={reveal}
        {...(data.canQueryProjectCode ? { queryProjectCode } : {})}
        {...(features ? { featureContext: features } : {})}
      >
        <ChangedFiles files={data.props.files} reveal={reveal} />
      </props.Component>
    </FeatureClientProvider>
  );
}

/** The host's diff lives in the native client; each file opens it at that file. */
function ChangedFiles(props: {
  readonly files: PullRequestCodeViewMount["props"]["files"];
  readonly reveal: (
    path: string,
    position?: undefined,
    options?: { readonly pathSide: "left" | "right" },
  ) => Promise<unknown>;
}) {
  return (
    <ul className="flex flex-col divide-y divide-border">
      {props.files.map((file) => (
        <li key={file.path}>
          <button
            type="button"
            className="flex min-h-11 w-full items-center gap-3 px-3 py-2 text-start text-sm"
            onClick={() =>
              void props.reveal(
                file.path,
                undefined,
                file.pathSide ? { pathSide: file.pathSide } : undefined,
              )
            }
          >
            <span className="min-w-0 flex-1 truncate font-mono">{file.path}</span>
            <span className="text-success">+{file.additions}</span>
            <span className="text-destructive">−{file.deletions}</span>
          </button>
        </li>
      ))}
      {props.files.length === 0 ? (
        <li className="p-3 text-sm text-muted-foreground">
          <T>No changed files are loaded.</T>
        </li>
      ) : null}
    </ul>
  );
}
