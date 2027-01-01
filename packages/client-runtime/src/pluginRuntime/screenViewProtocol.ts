import * as Schema from "effect/Schema";

import { FeatureBridgeContext, HostId } from "./featureBridge.ts";
import { ActivitySnapshotSchema } from "./workspacePanelProtocol.ts";

const Id = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256));
/** Counts up from one on the host. */
const Ordinal = Schema.Int.check(Schema.isGreaterThan(0));

/** Opaque key from a search result destination, as the web route accepts it. */
export const PluginResultKey = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9:._~-]{0,2047}$/),
);

/** Projects one view may list, and the longest label it is sent. */
export const SCREEN_VIEW_PROJECT_LIMIT = 2000;
export const SCREEN_VIEW_LABEL_LIMIT = 512;

const Thread = Schema.Struct({ threadId: HostId, projectId: HostId });

/** The whole state of a mounted screen view. The host sends all of it each time it changes. */
export const ScreenViewState = Schema.Struct({
  /** The page this state belongs to. A state of another scene needs a new page. */
  scene: Ordinal,
  environmentId: HostId,
  place: Schema.Struct({ projectId: HostId, stay: Ordinal }),
  hand: Schema.Union([
    Schema.Struct({ at: Schema.Literal("none") }),
    Schema.Struct({
      at: Schema.Literal("here"),
      thread: Thread,
      activity: ActivitySnapshotSchema,
      /** Present when the host can add context to this thread's composer, as for a panel. */
      attach: Schema.NullOr(Schema.Struct({ maxBytes: Schema.Int.check(Schema.isGreaterThan(0)) })),
      resultKey: Schema.optionalKey(PluginResultKey),
    }),
    Schema.Struct({ at: Schema.Literal("elsewhere"), thread: Thread }),
    Schema.Struct({ at: Schema.Literal("returning"), thread: Thread }),
  ]),
  /** The project of a trip the host is still checking. */
  movingTo: Schema.NullOr(HostId),
  /** The only projects the view may travel to or read. */
  projects: Schema.Array(
    Schema.Struct({
      projectId: HostId,
      label: Schema.String.check(Schema.isMaxLength(SCREEN_VIEW_LABEL_LIMIT)),
      generation: Schema.optionalKey(Id),
    }),
  ).check(Schema.isMaxLength(SCREEN_VIEW_PROJECT_LIMIT)),
  /** Whether this connection may read project files. */
  canReadFiles: Schema.Boolean,
  /** Set when the host relays preview and device frames and this session may read screens. */
  screens: Schema.optionalKey(Schema.Literal(true)),
  /** Present when the host lets the view read its own plugin's operations as its current owner. */
  feature: Schema.optionalKey(FeatureBridgeContext),
});
export type ScreenViewState = typeof ScreenViewState.Type;

/**
 * The live view of one plugin screen, mounted once. A changed place, thread, trip or grant reaches
 * the page as a `view` message, never as another mount.
 */
export const ScreenViewMount = Schema.Struct({
  surface: Schema.Literal("screen.view"),
  /** `<pluginId>/<localId>` of the screen. */
  contributionId: Id,
  /** The admitted release the screen was listed from; the page renders no other. */
  release: Schema.Struct({ pluginId: Id, releaseId: Id }),
  state: ScreenViewState,
});
export type ScreenViewMount = typeof ScreenViewMount.Type;

/** The stay and thread a view's page asks for. The host refuses a request of an earlier one. */
export const ScreenViewAsker = Schema.Struct({
  stay: Ordinal,
  threadId: Schema.NullOr(HostId),
});
