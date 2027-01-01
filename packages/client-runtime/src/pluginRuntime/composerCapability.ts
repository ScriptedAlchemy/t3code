import type { CapabilityHostState, PluginCapability } from "./capabilities.ts";
import { commandMayCall } from "./commandRules.ts";
import { composerCommandHandlers, type NativeCommandTarget } from "./commands.ts";
import { ownRewindCopy, type RewindCopyRef } from "./composerDrafts.ts";
import type { PluginRuntimeHandlers } from "./host.ts";
import {
  isPluginRuntimeComposerMethod,
  type PluginRuntimeComposerMethod,
  type PluginRuntimeMethod,
  PluginRuntimeMethods,
  type PluginRuntimeMount,
} from "./protocol.ts";

/** One of the app's rewind copies, as a drafts page may name it. */
export interface RewindCopy {
  readonly commandId: string;
  readonly environmentId: string;
  readonly threadId: string;
}

/** How a client keeps its outbox and rewind copies, for a composer.drafts page. */
export interface ComposerDraftsServices {
  /** Whether the environment's outbox still holds a message. */
  outboxHolds(environmentId: string, id: string): boolean;
  /** The app's rewind copies as they are now, read again before each answer. */
  rewindCopies(): Promise<ReadonlyArray<RewindCopy>>;
  /** Puts a copy back; answers the error to show, or null. */
  putBack(copy: RewindCopy): Promise<string | null> | string | null;
  /** Removes a copy's files. */
  discard(copy: RewindCopy): Promise<void>;
  /**
   * Whether the user's use or discard of this copy is open now. The host acts on a copy only then,
   * never at a page's own word.
   */
  acting(named: RewindCopyRef): boolean;
}

/**
 * What a client gives the composer capability: its native composer, which a command or composer
 * part edits, and its outbox and rewind copies for a drafts page. Either may be missing; its calls
 * then answer unavailable.
 */
export interface ComposerServices {
  /** The native composer as it is now, read per call. */
  readonly target?: () => NativeCommandTarget;
  readonly drafts?: ComposerDraftsServices;
}

const DRAFTS_METHODS = [
  "drafts.askDelivery",
  "drafts.rewindPutBack",
  "drafts.rewindDiscard",
] as const;
type DraftsMethod = (typeof DRAFTS_METHODS)[number];

const COMPOSER_METHODS = (Object.keys(PluginRuntimeMethods) as PluginRuntimeMethod[]).filter(
  isPluginRuntimeComposerMethod,
);

const isDraftsMethod = (method: PluginRuntimeMethod): method is DraftsMethod =>
  (DRAFTS_METHODS as ReadonlyArray<string>).includes(method);

/**
 * The host's rule for composer calls, moved here unchanged. A command answers once; a composer
 * part edits the live draft for as long as it shows. A drafts page's calls need only its surface;
 * the handlers keep them to its environment's outbox and rewind copies.
 */
function composerAdmits(
  mount: PluginRuntimeMount,
  method: PluginRuntimeMethod,
  _params: unknown,
  host: CapabilityHostState,
): boolean {
  if (isDraftsMethod(method)) return true;
  if (!isPluginRuntimeComposerMethod(method)) return false;
  // A command answers once; a composer part edits the live draft for as long as it shows.
  if (host.latest.surface === "composer.surface") return commandMayCall(host.latest, method, false);
  if (mount.surface !== "command") return false;
  return commandMayCall(mount, method, host.commandSettled);
}

/**
 * Each composer edit through the native composer read now, answering as the host's composer calls
 * always have: applied, or refused. An edit runs before the request returns, so edits apply in the
 * order the page sent them.
 */
function composerHandlers(target: () => NativeCommandTarget): PluginRuntimeHandlers {
  const handle =
    (method: PluginRuntimeComposerMethod) =>
    async (params: unknown): Promise<unknown> => {
      let applied: boolean;
      try {
        applied = await composerCommandHandlers(target())[method](params as never);
      } catch {
        applied = false;
      }
      return applied ? { ok: true } : { ok: false, code: "refused" };
    };
  return Object.fromEntries(
    COMPOSER_METHODS.map((method) => [method, handle(method)]),
  ) as PluginRuntimeHandlers;
}

/**
 * A drafts page asks whether its environment's outbox still holds a message, and has the app put
 * back or discard one of that environment's rewind copies, only the one whose card the user is
 * using or discarding now; it reaches no other environment's.
 */
function draftsHandlers(
  environmentId: string,
  drafts: ComposerDraftsServices,
): PluginRuntimeHandlers {
  const own = async (named: RewindCopyRef) =>
    drafts.acting(named)
      ? ownRewindCopy(await drafts.rewindCopies(), environmentId, named)
      : undefined;
  return {
    "drafts.askDelivery": async ({ id }) => !drafts.outboxHolds(environmentId, id),
    "drafts.rewindPutBack": async (named) => {
      const copy = await own(named);
      return copy === undefined ? null : drafts.putBack(copy);
    },
    "drafts.rewindDiscard": async (named) => {
      const copy = await own(named);
      if (copy !== undefined) await drafts.discard(copy);
      return null;
    },
  };
}

export const composerCapability: PluginCapability<ComposerServices> = {
  id: "composer",
  methods: [...COMPOSER_METHODS, ...DRAFTS_METHODS],
  admits: composerAdmits,
  handlers: (mount, services) => {
    if (services === undefined) return {};
    if (mount.surface === "composer.drafts")
      return services.drafts === undefined
        ? {}
        : draftsHandlers(mount.environmentId, services.drafts);
    if (mount.surface === "command" || mount.surface === "composer.surface")
      return services.target === undefined ? {} : composerHandlers(services.target);
    return {};
  },
};
