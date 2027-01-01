import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  sessionGrantsScope,
  type SessionGrantInput,
} from "@t3tools/contracts/auth";
import type { ServerConfig } from "@t3tools/contracts/server";
import { isHostPath } from "@t3tools/shared/path";

import { featureContributionGeneration } from "./admission.ts";
import { isPluginRuntimeKind, type PluginRuntimeContribution } from "./contributions.ts";
import {
  answerFeatureInvoke,
  type FeatureBridgeContext,
  type FeatureInvokeParams,
} from "./featureBridge.ts";
import type { PluginRuntimeHandlers } from "./host.ts";
import {
  FILE_PREVIEW_ACTIONS_MAX_BYTES,
  type FilePreviewActionsComposedMount,
  type FilePreviewActionsMount,
  type FilePreviewActionsViewData,
} from "./protocol.ts";
import type { FileViewSurface } from "./viewPlacements.ts";

type Config = Pick<ServerConfig, "environment" | "featurePlugins"> | null | undefined;
type Scope = FilePreviewActionsMount["scope"];
type Selection = FilePreviewActionsMount["selection"];

/** The fields of a workspace file read that decide whether its actions may open. */
export interface FilePreviewActionsFile {
  readonly relativePath: string;
  readonly contents: string;
  readonly byteLength: number;
  readonly truncated: boolean;
  readonly exists?: boolean | undefined;
  readonly readOnly?: boolean | undefined;
  readonly sourceIdentity?:
    | { readonly checkoutDigest: string; readonly sha256: string }
    | undefined;
}

type FilePreviewActionsInput =
  | {
      readonly status: "ready";
      readonly data: FilePreviewActionsViewData;
      /** Changes whenever the file's contents do, so a client can remount over the new text. */
      readonly key: string;
    }
  /** Larger than one mount carries. The file is refused whole, never cut short. */
  | { readonly status: "too-large"; readonly byteLength: number; readonly limit: number }
  /** Missing, outside the checkout, or behind a link the workspace cannot write. */
  | { readonly status: "unavailable" };

/** Whether a path names a file inside the checkout, as the web host requires before mounting. */
function isCheckoutRelativePath(path: string): boolean {
  return (
    !isHostPath(path) &&
    !/[\\:]/.test(path) &&
    !path.includes("\0") &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

const utf8Length = (text: string) => new TextEncoder().encode(text).length;

/**
 * What a client may hand a file's actions. A file the server read only in part, or one too large
 * for a mount, is reported as too large rather than passed on shortened.
 */
export function filePreviewActionsInput(
  file: FilePreviewActionsFile,
  initialLine: number | null,
): FilePreviewActionsInput {
  if (file.exists === false || file.readOnly === true || !isCheckoutRelativePath(file.relativePath))
    return { status: "unavailable" };
  const limit = FILE_PREVIEW_ACTIONS_MAX_BYTES;
  const byteLength = Math.max(file.byteLength, utf8Length(file.contents));
  if (file.truncated || byteLength > limit) return { status: "too-large", byteLength, limit };
  return {
    status: "ready",
    data: {
      path: file.relativePath,
      text: file.contents,
      initialLine:
        initialLine !== null && Number.isInteger(initialLine) && initialLine >= 1
          ? initialLine
          : null,
      // The checkout's digest changes when files elsewhere in the workspace do.
      workspaceRevision: file.sourceIdentity?.checkoutDigest ?? null,
    },
    key: JSON.stringify([file.relativePath, file.sourceIdentity?.sha256 ?? file.contents]),
  };
}

/**
 * The listed contribution as a selection, while this environment still runs exactly the release
 * it was listed from. Null otherwise, so a client never opens one release's view under another.
 */
function filePreviewActionsSelection(
  config: Config,
  environmentId: string,
  contribution: Pick<PluginRuntimeContribution, "id" | "pluginId" | "releaseId">,
): Selection | null {
  return featureContributionGeneration(config, environmentId, contribution) === null
    ? null
    : {
        contributionId: contribution.id,
        pluginId: contribution.pluginId,
        releaseId: contribution.releaseId,
      };
}

/**
 * The feature bridge context for a file's actions: owned by the file's thread, carrying only the
 * shown plugins' declarations and this session's grants. The host reads it again per request.
 */
function filePreviewActionsFeature(
  config: Config,
  scope: Scope,
  pluginIds: ReadonlyArray<string>,
  session: SessionGrantInput | null,
): FeatureBridgeContext | null {
  if (config?.environment.environmentId !== scope.environmentId) return null;
  return {
    owner: scope,
    config: {
      environment: { environmentId: config.environment.environmentId },
      featurePlugins: (config.featurePlugins ?? []).filter((plugin) =>
        pluginIds.includes(plugin.pluginId),
      ),
    },
    canRead: session !== null && sessionGrantsScope(session, AuthOrchestrationReadScope),
    canReadFiles: session !== null && sessionGrantsScope(session, AuthFilesystemReadScope),
    // File actions only read; a command needs a mount that asks before it runs.
    canOperate: false,
  };
}

function filePreviewActionsMount(input: {
  readonly view: FileViewSurface;
  readonly scope: Scope;
  readonly selection: Selection;
  readonly data: FilePreviewActionsViewData;
  readonly feature: FeatureBridgeContext | null;
}): FilePreviewActionsMount {
  return {
    surface: "view",
    view: input.view,
    scope: input.scope,
    data: input.data,
    selection: input.selection,
    ...(input.feature === null ? {} : { feature: input.feature }),
  };
}

/**
 * The bridge handlers of mounted file actions. Each read is checked against the context the
 * client holds when it arrives, so a revoked grant or a reloaded release refuses it.
 */
export function filePreviewActionsHandlers(input: {
  readonly feature: () => FeatureBridgeContext | null;
  readonly invoke: (
    params: FeatureInvokeParams,
    generation: string,
    signal: AbortSignal,
  ) => ReturnType<Parameters<typeof answerFeatureInvoke>[3]>;
}): PluginRuntimeHandlers {
  return {
    "feature.invoke": (params, signal) =>
      answerFeatureInvoke(input.feature(), params, signal, input.invoke),
  };
}

/** Where a screen's own read of the file stands. Only a settled read of its own is `read`. */
export type FilePreviewActionsRead =
  | { readonly status: "reading" }
  | { readonly status: "failed"; readonly message: string }
  | { readonly status: "read"; readonly file: FilePreviewActionsFile };

export type FilePreviewActionsScreenState =
  | { readonly status: "loading" }
  | { readonly status: "not-running" }
  | { readonly status: "failed"; readonly message: string }
  | { readonly status: "too-large"; readonly byteLength: number; readonly limit: number }
  | { readonly status: "unavailable" }
  | { readonly status: "mounted"; readonly mount: FilePreviewActionsMount; readonly key: string };

/**
 * What a client's file actions screen shows. A listed contribution whose release no longer runs is
 * not mounted under another; nothing mounts until the screen's own read settles; and a file too
 * large for one mount is reported, never mounted shortened.
 */
export function filePreviewActionsScreen(input: {
  /** The file surface the listed contribution belongs to. */
  readonly view: FileViewSurface;
  readonly config: Config;
  readonly scope: Scope | null;
  readonly contribution: Pick<PluginRuntimeContribution, "id" | "pluginId" | "releaseId">;
  readonly read: FilePreviewActionsRead;
  readonly initialLine: number | null;
  readonly session: SessionGrantInput | null;
}): FilePreviewActionsScreenState {
  const { config, scope, contribution } = input;
  const environmentId = scope?.environmentId ?? config?.environment.environmentId ?? "";
  const selection = filePreviewActionsSelection(config, environmentId, contribution);
  if (selection === null) return { status: "not-running" };
  if (input.read.status === "failed") return { status: "failed", message: input.read.message };
  if (input.read.status === "reading" || scope === null) return { status: "loading" };
  const file = filePreviewActionsInput(input.read.file, input.initialLine);
  if (file.status !== "ready") return file;
  const feature = filePreviewActionsFeature(config, scope, [selection.pluginId], input.session);
  return {
    status: "mounted",
    mount: filePreviewActionsMount({
      view: input.view,
      scope,
      selection,
      data: file.data,
      feature,
    }),
    // A changed file, release or view is a new page.
    key: JSON.stringify([input.view, selection, file.key]),
  };
}

const WRAPS_ACTIONS = [
  "view.decorator:file.preview.actions",
  "view.replacement:file.preview.actions",
] as const;

/**
 * Whether a plugin decorates or replaces a file's actions. A client then lists one more entry that
 * opens them composed, as web's actions strip, beside each contribution's own entry.
 */
export function composesFilePreviewActions(
  contributions: ReadonlyArray<PluginRuntimeContribution>,
): boolean {
  return contributions.some((contribution) => isPluginRuntimeKind(contribution, ...WRAPS_ACTIONS));
}

/** The most views one composed file actions page mounts, as its mount schema allows. */
export const FILE_PREVIEW_ACTIONS_MAX_VIEWS = 64;

export type FilePreviewActionsComposedScreenState =
  | Exclude<FilePreviewActionsScreenState, { readonly status: "mounted" }>
  | { readonly status: "too-many-views"; readonly count: number; readonly limit: number }
  | {
      readonly status: "mounted";
      readonly mount: FilePreviewActionsComposedMount;
      readonly key: string;
    };

/**
 * What a client's composed file actions screen shows: every file action view whose release this
 * environment still runs exactly, while at least one of them decorates or replaces the actions.
 * Otherwise it is `not-running`; the client still lists each contribution on its own.
 */
export function filePreviewActionsComposedScreen(input: {
  readonly config: Config;
  readonly scope: Scope | null;
  readonly contributions: ReadonlyArray<PluginRuntimeContribution>;
  readonly read: FilePreviewActionsRead;
  readonly initialLine: number | null;
  readonly session: SessionGrantInput | null;
}): FilePreviewActionsComposedScreenState {
  const { config, scope } = input;
  const environmentId = scope?.environmentId ?? config?.environment.environmentId ?? "";
  const shown = input.contributions.filter(
    (contribution) =>
      isPluginRuntimeKind(
        contribution,
        "view.contribution:file.preview.actions",
        ...WRAPS_ACTIONS,
      ) && filePreviewActionsSelection(config, environmentId, contribution) !== null,
  );
  if (!composesFilePreviewActions(shown)) return { status: "not-running" };
  // More views than one page mounts: say so, never mount some of them or a page that cannot load.
  if (shown.length > FILE_PREVIEW_ACTIONS_MAX_VIEWS)
    return {
      status: "too-many-views",
      count: shown.length,
      limit: FILE_PREVIEW_ACTIONS_MAX_VIEWS,
    };
  if (input.read.status === "failed") return { status: "failed", message: input.read.message };
  if (input.read.status === "reading" || scope === null) return { status: "loading" };
  const file = filePreviewActionsInput(input.read.file, input.initialLine);
  if (file.status !== "ready") return file;
  const views = shown.map(({ id, pluginId, releaseId }) => ({
    contributionId: id,
    pluginId,
    releaseId,
  }));
  const feature = filePreviewActionsFeature(
    config,
    scope,
    views.map((view) => view.pluginId),
    input.session,
  );
  return {
    status: "mounted",
    mount: {
      surface: "file.preview.actions",
      view: "file.preview.actions",
      scope,
      data: file.data,
      views,
      ...(feature === null ? {} : { feature }),
    },
    // A changed file or set of releases is a new page.
    key: JSON.stringify([views, file.key]),
  };
}
