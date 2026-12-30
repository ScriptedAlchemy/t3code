import { CommandId, type EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PluginCatalogEntry } from "@t3tools/contracts/pluginCatalog";
import {
  PLUGIN_OPERATION_MAX_DEADLINE_MS,
  type ServerFeaturePlugin,
} from "@t3tools/contracts/plugins";
import type {
  PluginScreenDeclaration,
  PluginScreenItem,
  PluginScreenParameters,
  PluginScreenView,
} from "@t3tools/contracts/pluginScreens";
import type { ServerConfig } from "@t3tools/contracts/server";
import { defineFeatureScreenOperation } from "@t3tools/plugin-api/feature";
import type { FeatureCommandResult, FeatureResult } from "@t3tools/plugin-api/feature-client";
import { defineFeatureScreenCommand } from "@t3tools/plugin-api/feature-domain";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Equal from "effect/Equal";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-i18n";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { type Marked, MarkedText, translatableMessage } from "../errors/translatable.ts";
import {
  EXTERNAL_HISTORY_PLUGIN_ID,
  EXTERNAL_HISTORY_SCREEN_ID,
} from "../externalHistory/index.ts";
import { MODEL_EVALUATIONS_PLUGIN_ID } from "../modelEvaluations/index.ts";
import { executeFeatureCommand } from "../rpc/featureCommands.ts";
import { invokeFeatureOperation } from "../rpc/featureOperations.ts";
import { createCommandPermissions } from "../state/commandPermissions.ts";
import {
  createEnvironmentCommand,
  createEnvironmentQueryAtomFamily,
  withEnvironmentRpcPermissions,
} from "../state/runtime.ts";
import { SKILLS_LIBRARY_PLUGIN_ID } from "./index.ts";

type ServerCommand = NonNullable<ServerFeaturePlugin["domains"]>[number]["commands"][number];
/** A command a screen can run, with what the plugin wants asked first. */
export type PluginScreenCommand = Omit<ServerCommand, "scope"> & {
  readonly scope: "environment" | "project";
  readonly domainId: string;
};

/** A declared screen with the operation that fills it, ready to ask for. */
export interface PluginScreen extends PluginScreenDeclaration {
  readonly scope: "environment" | "project";
  /** Those that fit its scope. Only a project screen has a project to change. */
  readonly commands: ReadonlyArray<PluginScreenCommand>;
  readonly source: {
    readonly pluginId: string;
    readonly releaseId: string;
    readonly hostApiVersion: string;
    /** Part of the request, so a restarted plugin is asked again. */
    readonly generation: string;
    readonly operationVersion: string;
    /**
     * The history permission, for the plugin that reads history. Part of the request, so an answer
     * from before it was turned off is never shown again.
     */
    readonly historyAllowed?: boolean;
  };
}

function runningFeature(config: Pick<ServerConfig, "featurePlugins"> | null, pluginId: string) {
  return config?.featurePlugins?.find(
    (entry): entry is ServerFeaturePlugin & { readonly generation: string } =>
      entry.pluginId === pluginId && entry.available && entry.generation !== undefined,
  );
}

export function pluginHostSetting(
  config: Pick<ServerConfig, "environment" | "featurePlugins" | "settings"> | null,
  { kind, pluginId, installed, accountRequest, startsAfterRestart }: PluginCatalogEntry,
) {
  if (!config || kind !== "feature" || !installed || accountRequest || startsAfterRestart)
    return null;
  const running = runningFeature(config, pluginId);
  if (!running) return null;
  // A disabled or replaced release can still run until restart. Keep its opt-out reachable.
  const canEnable =
    installed.enabled &&
    installed.unavailable === undefined &&
    running.releaseId === installed.releaseId;
  const { capabilities } = config.environment;
  const { settings } = config;
  switch (running.pluginId) {
    case EXTERNAL_HISTORY_PLUGIN_ID:
      return capabilities.externalHistory === 1 && (canEnable || settings.externalHistory.enabled)
        ? "externalHistory"
        : null;
    case MODEL_EVALUATIONS_PLUGIN_ID:
      return capabilities.modelEvaluations === true &&
        (canEnable || settings.enableModelEvaluations)
        ? "modelEvaluations"
        : null;
    case SKILLS_LIBRARY_PLUGIN_ID:
      return capabilities.skillsLibrary === true && (canEnable || settings.skillsLibraryEnabled)
        ? "skillsLibrary"
        : null;
    default:
      return null;
  }
}

/**
 * The settings pages and screens the host can draw for a running plugin, without loading its code.
 * Both are gone while it is off or starting.
 */
export function pluginHostSurface(
  config:
    | (Pick<ServerConfig, "featurePlugins"> & {
        readonly settings?: Pick<ServerConfig["settings"], "externalHistory">;
      })
    | null,
  pluginId: string,
): {
  readonly settingsPages: NonNullable<ServerFeaturePlugin["settingsPages"]>;
  readonly screens: ReadonlyArray<PluginScreen>;
} {
  const plugin = runningFeature(config, pluginId);
  if (!plugin) return { settingsPages: [], screens: [] };
  const { releaseId, hostApiVersion, generation } = plugin;
  const commands = (plugin.domains ?? []).flatMap((domain) =>
    domain.commands.flatMap(({ scope, ...command }) =>
      scope === undefined ? [] : [{ ...command, scope, domainId: domain.localId }],
    ),
  );
  return {
    settingsPages: plugin.settingsPages ?? [],
    screens: (plugin.screens ?? []).flatMap((screen) => {
      const operation = plugin.operations.find(({ localId }) => localId === screen.operationId);
      return operation === undefined || operation.scope === "thread"
        ? []
        : [
            {
              ...screen,
              scope: operation.scope,
              commands: commands.filter(
                ({ scope }) => scope === "environment" || scope === operation.scope,
              ),
              source: {
                pluginId,
                releaseId,
                hostApiVersion,
                generation,
                operationVersion: operation.version,
                ...(pluginId === EXTERNAL_HISTORY_PLUGIN_ID && {
                  historyAllowed: config?.settings?.externalHistory.enabled === true,
                }),
              },
            },
          ];
    }),
  };
}

/** Whether the user picks the models of this plugin's agents, which only web and desktop offer. */
export const pluginHasModelRoles = (
  config: Pick<ServerConfig, "featurePlugins"> | null,
  pluginId: string,
): boolean =>
  config?.featurePlugins?.some(
    (plugin) => plugin.pluginId === pluginId && (plugin.modelRoles?.length ?? 0) > 0,
  ) === true;

/** The server searches history for agents, but its release gives this app no screen to search from. */
export const externalHistoryNeedsUpdate = (
  config: Pick<ServerConfig, "environment" | "featurePlugins"> | null,
): boolean =>
  config?.environment.capabilities.externalHistory === 1 &&
  !pluginHostSurface(config, EXTERNAL_HISTORY_PLUGIN_ID).screens.some(
    ({ localId }) => localId === EXTERNAL_HISTORY_SCREEN_ID,
  );

/** Give a screen's component this key, so it starts empty when its permission changes. */
export const pluginScreenAccessKey = ({ source }: Pick<PluginScreen, "source">): string =>
  String(source.historyAllowed);

/**
 * What stays up beside an error. A history result or message does not: it answers another search,
 * or its source changed or is gone. The form stays, so the user can search again.
 */
export function pluginScreenBesideError(
  { source }: Pick<PluginScreen, "source">,
  view: PluginScreenView,
): PluginScreenView | null {
  if (source.historyAllowed === undefined) return view;
  const form = view.sections.filter(({ items }) => items.some((item) => "id" in item));
  return form.length === 0 ? null : { sections: form };
}

/** The last answer on screen, with the parameters and language of the read that gave it. */
export interface PluginScreenAnswer {
  readonly view: PluginScreenView;
  readonly parameters: PluginScreenParameters;
  readonly locale: string;
}

/**
 * The button under a screen: Stop while it reads on, or Resume with the parameters to read next.
 * A history read can take a while from its first step, so it can be stopped before any answer.
 */
export function pluginScreenReading(
  { source }: Pick<PluginScreen, "source">,
  read: {
    readonly parameters: PluginScreenParameters;
    readonly locale: string;
    readonly answer: PluginScreenAnswer | null;
    readonly pending: boolean;
    readonly stopped: boolean;
    readonly failed: boolean;
  },
):
  | { readonly action: "stop" }
  | { readonly action: "resume"; readonly from: PluginScreenParameters }
  | null {
  if (read.failed) return null;
  // An answer to other parameters or in another language says nothing about where this read is.
  const next =
    read.answer?.parameters === read.parameters && read.answer.locale === read.locale
      ? read.answer.view.continues
      : undefined;
  if (read.stopped) return { action: "resume", from: next ?? read.parameters };
  if (read.pending)
    return next !== undefined || source.historyAllowed !== undefined ? { action: "stop" } : null;
  return next === undefined ? null : { action: "resume", from: next };
}

/** Whether a project can be chosen for what the host draws. A link-only screen keeps its opener's. */
export const pluginSurfaceUsesProjects = ({
  settingsPages,
  screens,
}: ReturnType<typeof pluginHostSurface>): boolean =>
  screens.some(({ scope, linkOnly }) => !linkOnly && scope === "project") ||
  settingsPages.some(({ fields }) => fields.some(({ scopes }) => scopes.includes("project")));

export interface PluginScreenQuery {
  readonly screen: Pick<PluginScreen, "localId" | "operationId" | "scope" | "source">;
  readonly projectId: ProjectId | null;
  readonly parameters: PluginScreenParameters;
  /** The app's catalog language. Part of the request, so a language change asks again. */
  readonly locale: string;
}

type FailureCode = Extract<FeatureResult<never, never>, { readonly ok: false }>["code"];
const failureText = (code: FailureCode): Marked => {
  switch (code) {
    case "unavailable":
    case "incompatible":
    case "cancelled":
      return msg("This plugin isn't running right now. Try again.");
    case "forbidden":
      return msg("This connection can't read from this plugin.");
    case "invalid-scope":
      return msg("This screen isn't available here.");
    case "deadline":
      return msg("The plugin took too long to answer. Try again.");
    default:
      return msg("The plugin couldn't show this screen.");
  }
};

/** `message` is for the user: the plugin's own when it gave one, which is never translated. */
class PluginScreenError extends Schema.TaggedError<PluginScreenError>()("PluginScreenError", {
  message: Schema.String,
  i18nMessage: Schema.optionalKey(MarkedText),
}) {}

/** Counts the changes made from a plugin's screens, so every open one of them reads again. */
const screenChanges = Atom.family((_pluginOnEnvironment: string) => Atom.make(0));
const changesOf = (environmentId: EnvironmentId, { pluginId }: PluginScreen["source"]) =>
  screenChanges(JSON.stringify([environmentId, pluginId]));

/** A plugin's scan that never ends pauses here, and the user can resume it. */
const MAX_FOLLOWED_ANSWERS = 100;

/** Reads a screen and what it continues with, one answer at a time. Interrupting it ends the read. */
export const followPluginScreen = Effect.fn("PluginScreens.follow")(function* <E, R>(
  read: (parameters: PluginScreenParameters) => Effect.Effect<PluginScreenView, E, R>,
  parameters: PluginScreenParameters,
  emit: (view: PluginScreenView) => Effect.Effect<void>,
): Effect.fn.Return<PluginScreenView, E, R> {
  let current = parameters;
  const steps = [parameters];
  while (true) {
    const view = yield* read(current);
    const { continues, ...settled } = view;
    if (continues === undefined) return view;
    // Going back to a step, directly or through others, would never end.
    if (steps.some((step) => Equal.equals(step, continues))) return settled;
    if (steps.length === MAX_FOLLOWED_ANSWERS) return view;
    yield* emit(view);
    steps.push(continues);
    current = continues;
  }
});

/** Reads one screen. Nothing is cached: each opening and each submit asks the plugin again. */
export function createPluginScreenAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  createRequestId: () => string,
) {
  return createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:plugin-screen",
    staleTimeMs: 0,
    idleTtlMs: 0,
    refreshTrigger: ({
      environmentId,
      input,
    }: {
      readonly environmentId: EnvironmentId;
      readonly input: PluginScreenQuery;
    }) => changesOf(environmentId, input.screen.source),
    execute: Effect.fn("PluginScreens.read")(function* (
      { screen, projectId, parameters, locale }: PluginScreenQuery,
      emit,
    ) {
      const registry = yield* AtomRegistry.AtomRegistry;
      const { environmentId } = (yield* EnvironmentSupervisor).target;
      const { operationVersion, generation, historyAllowed: _, ...identity } = screen.source;
      const read = Effect.fnUntraced(function* (step: PluginScreenParameters) {
        const result = yield* invokeFeatureOperation(
          identity,
          defineFeatureScreenOperation({
            localId: screen.operationId,
            version: operationVersion,
            scope: screen.scope,
          }),
          { screenId: screen.localId, parameters: step, canContinue: true, locale },
          {
            scope:
              screen.scope === "project"
                ? { type: "project", environmentId, projectId: projectId ?? "" }
                : { type: "environment", environmentId },
            requestId: createRequestId(),
            deadlineMs: PLUGIN_OPERATION_MAX_DEADLINE_MS,
            expectedGeneration: generation,
          },
        ).pipe(withEnvironmentRpcPermissions(runtime, registry));
        if (result.ok) return result.value;
        return yield* new PluginScreenError(
          result.pluginError ?? translatableMessage(failureText(result.code)),
        );
      });
      return yield* followPluginScreen(read, parameters, emit);
    }),
  });
}

/** Fall back to the ordinary choice control unless each model selects exactly one option. */
export function pluginScreenModelOptions(
  item: Pick<Extract<PluginScreenItem, { kind: "choice" }>, "options">,
) {
  const values = new Set<string>();
  const models = new Set<string>();
  const options = [];
  for (const { value, label, generationModel } of item.options) {
    if (values.has(value)) return null;
    values.add(value);
    if (!value && !generationModel) continue;
    if (!value || !generationModel) return null;
    const key = `${generationModel.instanceId}/${generationModel.model}`;
    if (models.has(key)) return null;
    models.add(key);
    options.push({ value, label, ...generationModel });
  }
  return options.length > 0 ? options : null;
}

/** What a submit sends: every input of the view, as edited, under the submit's own parameters. */
export const submittedScreenParameters = (
  view: PluginScreenView,
  inputs: PluginScreenParameters,
  fixed: PluginScreenParameters | undefined,
): PluginScreenParameters => ({
  ...Object.fromEntries(
    view.sections.flatMap(({ items }) =>
      items.flatMap((item) => ("id" in item ? [[item.id, inputs[item.id] ?? item.value]] : [])),
    ),
  ),
  ...fixed,
});

/**
 * Whether an answer asks the user to correct what they just submitted: its text inputs still show
 * what was typed, and a danger text sits in a section with one. The cursor then stays in its field.
 * Any other answer, such as search results, starts a new form.
 */
export const pluginScreenAsksForCorrection = (
  previous: PluginScreenView,
  inputs: PluginScreenParameters,
  next: PluginScreenView,
): boolean => {
  const typed = submittedScreenParameters(previous, inputs, undefined);
  const forms = next.sections.filter(({ items }) =>
    items.some(({ kind }) => kind === "text-input"),
  );
  return (
    forms.some(({ items }) =>
      items.some((item) => item.kind === "text" && item.tone === "danger"),
    ) &&
    forms.every(({ items }) =>
      items.every((item) => item.kind !== "text-input" || item.value === typed[item.id]),
    )
  );
};

type CommandItem = Extract<PluginScreenItem, { readonly kind: "command" }>;

/** Whether a view can change anything, so the app can say when this connection may not. */
export const pluginScreenHasCommands = ({ sections }: PluginScreenView): boolean =>
  sections.some(({ items }) => items.some(({ kind }) => kind === "command"));

/** Identify the read that owns a command independently of edits submitted with it. */
export function pluginScreenRecordKey(
  environmentId: EnvironmentId,
  screen: Pick<PluginScreen, "source" | "localId" | "scope">,
  projectId: ProjectId | null,
  parameters: PluginScreenParameters,
): string {
  return JSON.stringify([
    environmentId,
    screen.source.pluginId,
    screen.localId,
    screen.scope === "project" ? projectId : null,
    Object.keys(parameters)
      .sort()
      .map((key) => [key, parameters[key]]),
  ]);
}

export interface PluginScreenChange {
  readonly recordKey: string;
  /** Names it once its screen has closed: the button, then what it acts on. */
  readonly title: string;
  readonly screen: Pick<PluginScreen, "localId" | "source">;
  readonly command: PluginScreenCommand;
  readonly projectId: ProjectId | null;
  readonly parameters: PluginScreenParameters;
}

/** What makes two presses the same change. The title is the plugin's text, in any language. */
const changeIdentity = ({ title: _, ...identity }: PluginScreenChange) => identity;

/** The change an item asks for, or undefined when the plugin has no command that fits this screen. */
export function pluginScreenChangeOf(
  screen: PluginScreen,
  projectId: ProjectId | null,
  item: CommandItem,
  parameters: PluginScreenParameters,
  recordKey: string,
): PluginScreenChange | undefined {
  const command = screen.commands.find(
    ({ domainId, localId }) => domainId === item.domainId && localId === item.commandId,
  );
  return (
    command && {
      recordKey,
      title: [item.label, item.subject].filter((part) => part !== undefined).join(" · "),
      screen: { localId: screen.localId, source: screen.source },
      command,
      projectId: screen.scope === "project" ? projectId : null,
      parameters,
    }
  );
}

/** What the dialog says under its title: what the item acts on, then the command's own message. */
export const pluginScreenConfirmationText = (
  { subject }: CommandItem,
  { message }: NonNullable<PluginScreenCommand["confirm"]>,
): string => [subject, message].filter((line) => line !== undefined).join("\n\n");

/** A change that may have been saved. Running it again keeps its ID, so it is saved once. */
export interface UnansweredPluginScreenChange {
  readonly change: PluginScreenChange;
  readonly commandId: string;
}

/** `message` is for the user: the plugin's own when it gave one, which is never translated. */
export type PluginScreenOutcome =
  | { readonly status: "done"; readonly message?: string; readonly close?: true }
  | {
      readonly status: "failed";
      readonly message: string;
      readonly i18nMessage?: MarkedText;
      readonly unanswered?: UnansweredPluginScreenChange;
    };

/** What a screen says above **Try again**, also after it was closed and opened again. */
export const unansweredChangeText: Marked = msg(
  "No answer came back, so this change may already be saved. Try again to check. It won't be saved twice.",
);

/** A lost connection closes the screen, so what it was waiting for is kept here. */
const unansweredChanges = Atom.keepAlive(
  Atom.make(new Map<string, UnansweredPluginScreenChange>()),
);
export const unansweredAtom = Atom.family((recordKey: string) =>
  Atom.writable(
    (get) => get(unansweredChanges).get(recordKey) ?? null,
    (context, retry: UnansweredPluginScreenChange | null) => {
      const current = context.get(unansweredChanges);
      if (!retry && !current.has(recordKey)) return;
      const next = new Map(current);
      if (retry) next.set(recordKey, retry);
      else next.delete(recordKey);
      context.set(unansweredChanges, next);
    },
  ),
);

/** A linked screen may cover the caller while its command is in flight. */
export function settlePluginScreenNavigation(
  change: PluginScreenChange,
  outcome: PluginScreenOutcome,
  currentRecord: string | null,
  navigation: { isFocused(): boolean; canGoBack(): boolean; goBack(): void },
): PluginScreenOutcome | null {
  if (change.recordKey !== currentRecord) return null;
  if (outcome.status === "failed" || !outcome.close) return outcome;
  if (navigation.isFocused() && navigation.canGoBack()) {
    navigation.goBack();
    return outcome;
  }
  // The caller stays mounted and must still report refresh failures.
  const { close: _, ...remaining } = outcome;
  return remaining;
}

const changeFailureText = (code: FeatureFailure["code"], uncertain: boolean): Marked => {
  if (uncertain) return unansweredChangeText;
  switch (code) {
    case "unavailable":
    case "incompatible":
    case "cancelled":
      return msg("This plugin isn't running right now, so nothing was changed. Try again.");
    case "forbidden":
      return msg("This connection can't make changes with this plugin.");
    default:
      return msg("The plugin couldn't make this change.");
  }
};
type FeatureFailure = Extract<FeatureCommandResult<never, never>, { readonly ok: false }>;

/** Sends one change and tells what came of it, without ever failing. */
export const applyPluginScreenChange = Effect.fn("PluginScreens.change")(function* (
  change: PluginScreenChange,
  registry: AtomRegistry.AtomRegistry,
  createId: () => string,
) {
  const waiting = unansweredAtom(change.recordKey);
  const outcome = yield* sendPluginScreenChange(change, registry.get(waiting), createId);
  registry.set(waiting, (outcome.status === "failed" && outcome.unanswered) || null);
  return outcome;
});

const sendPluginScreenChange = Effect.fnUntraced(function* (
  change: PluginScreenChange,
  unanswered: UnansweredPluginScreenChange | null,
  createId: () => string,
): Effect.fn.Return<PluginScreenOutcome, never, EnvironmentSupervisor> {
  const { environmentId } = (yield* EnvironmentSupervisor).target;
  const { screen, command, projectId, parameters } = change;
  const { domainId, ...declaration } = command;
  const {
    operationVersion: _operation,
    generation: _generation,
    historyAllowed: _history,
    ...identity
  } = screen.source;
  const again =
    unanswered !== null && Equal.equals(changeIdentity(unanswered.change), changeIdentity(change));
  const commandId = again ? unanswered.commandId : CommandId.make(createId());
  const result = yield* executeFeatureCommand(
    identity,
    domainId,
    defineFeatureScreenCommand(declaration),
    { screenId: screen.localId, parameters },
    {
      scope:
        command.scope === "project"
          ? { type: "project", environmentId, projectId: projectId ?? "" }
          : { type: "environment", environmentId },
      commandId,
      requestId: createId(),
      deadlineMs: PLUGIN_OPERATION_MAX_DEADLINE_MS,
      ...(command.confirm && { confirmed: true }),
    },
  );
  if (result.ok) return { status: "done", ...result.value };
  if (result.pluginError) return { status: "failed", ...result.pluginError };
  // Only the plugin's own answer settles whether the earlier attempt was saved.
  const uncertain = again || result.uncertain;
  return {
    status: "failed",
    ...translatableMessage(changeFailureText(result.code, uncertain)),
    ...(uncertain && { unanswered: { change, commandId } }),
  };
});

/**
 * Runs what a `command` item asks for. The app calls it only after the user agreed to what the
 * command's `confirm` declares, which is what the server is told.
 */
export function createPluginScreenChange<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  createId: () => string,
) {
  return {
    /** Whether this connection may run a plugin's commands at all. */
    permissionAtom: createCommandPermissions(runtime, WS_METHODS.pluginsCommand).permissionAtom,
    unansweredAtom,
    ...createEnvironmentCommand(runtime, {
      label: "environment-data:plugin-screen-change",
      // A second press while the first is running is the same change.
      concurrency: {
        mode: "singleFlight",
        key: ({
          environmentId,
          input,
        }: {
          readonly environmentId: EnvironmentId;
          readonly input: PluginScreenChange;
        }) => JSON.stringify([environmentId, changeIdentity(input)]),
      },
      execute: Effect.fnUntraced(function* (change: PluginScreenChange, registry, environmentId) {
        const outcome = yield* applyPluginScreenChange(change, registry, createId).pipe(
          withEnvironmentRpcPermissions(runtime, registry),
        );
        if (outcome.status === "done")
          registry.update(changesOf(environmentId, change.screen.source), (count) => count + 1);
        return outcome;
      }),
    }),
  };
}
