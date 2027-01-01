import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  ForwardCompatibleArray,
  ForwardCompatibleUnionArray,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

const LocalId = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9._-]*$/),
  Schema.isMaxLength(128),
);
const Label = Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty(), Schema.isMaxLength(120));
const Line = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(512));

const commonSetting = {
  id: LocalId,
  label: Label,
  searchTerms: Schema.optionalKey(
    Schema.Array(
      Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty(), Schema.isMaxLength(100)),
    ).check(Schema.isMaxLength(24)),
  ),
  scopes: Schema.NonEmptyArray(Schema.Literals(["environment", "project"])).check(
    Schema.isUnique(),
  ),
};
export const PluginSettingField = Schema.Union([
  Schema.Struct({ ...commonSetting, kind: Schema.Literal("boolean"), default: Schema.Boolean }),
  Schema.Struct({
    ...commonSetting,
    kind: Schema.Literal("number"),
    default: Schema.Number.check(Schema.isFinite()),
  }),
  Schema.Struct({
    ...commonSetting,
    kind: Schema.Literal("text"),
    default: Schema.String.check(Schema.isMaxLength(4096)),
  }),
  Schema.Struct({
    ...commonSetting,
    kind: Schema.Literal("secret-reference"),
    default: Schema.Null,
  }),
]);
export type PluginSettingField = typeof PluginSettingField.Type;

/** The saved fields of a `settings.page`, for a client that has not loaded the page's own code. */
export const PluginSettingsPageFields = Schema.Struct({
  /** The contribution ID that keys its saved values. */
  id: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(257)),
  title: Label,
  searchTerms: commonSetting.searchTerms,
  fields: ForwardCompatibleArray(PluginSettingField),
});
export type PluginSettingsPageFields = typeof PluginSettingsPageFields.Type;

export const PluginScreenPlacement = Schema.Literals([
  "sidebar",
  "thread-actions",
  "composer-actions",
]);
export type PluginScreenPlacement = typeof PluginScreenPlacement.Type;

/** A screen the host draws from data, so it needs no plugin code on the client. */
export const PluginScreenDeclaration = Schema.Struct({
  localId: LocalId,
  title: Label,
  description: Schema.optionalKey(Line),
  /** An environment or project read that takes a `PluginScreenRequest` and returns a `PluginScreenView`. */
  operationId: LocalId,
  /** Additional places to open the same screen outside the plugin's Settings page. */
  placements: Schema.optionalKey(
    Schema.NonEmptyArray(PluginScreenPlacement).check(Schema.isUnique()),
  ),
  /** Opened only by a link that carries its parameters, so the plugin's page does not list it. */
  linkOnly: Schema.optionalKey(Schema.Literal(true)),
  /** The release's web remote exports a live view for this screen. A client without one draws the screen. */
  view: Schema.optionalKey(Schema.Literal(true)),
});
export type PluginScreenDeclaration = typeof PluginScreenDeclaration.Type;

/** What a link or an input carries. The plugin must check it: it can name anything. */
export const PluginScreenParameters = Schema.Record(
  LocalId,
  Schema.Union([Schema.String.check(Schema.isMaxLength(4096)), Schema.Boolean]),
).check(Schema.isMaxProperties(32));
export type PluginScreenParameters = typeof PluginScreenParameters.Type;

export const PluginScreenRequest = Schema.Struct({
  screenId: LocalId,
  parameters: PluginScreenParameters,
  /**
   * The client follows `PluginScreenView.continues`. Without it, the plugin must answer in full and
   * link to the rest, since an older client or server drops `continues`.
   */
  canContinue: Schema.optionalKey(Schema.Literal(true)),
  /** This client can show the installed release's isolated visual alongside the native list. */
  canShowVisual: Schema.optionalKey(Schema.Literal(true)),
  /**
   * The language the client's app is in, such as "pt-BR". Answer in it, or in English when the
   * plugin does not have it. An older client or server leaves it out.
   */
  locale: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(35))),
});
export type PluginScreenRequest = typeof PluginScreenRequest.Type;

/**
 * What a screen's command takes. It has no language: a retry must send the same input, and the
 * user can change the language in between.
 */
export const PluginScreenCommandRequest = PluginScreenRequest.mapFields(
  Struct.omit(["locale", "canShowVisual"]),
);

/**
 * What the host asks before a command runs. It is declared with the command, so no answer from the
 * plugin can leave it out, and the server refuses a call that does not say it was confirmed.
 */
export const PluginCommandConfirmation = Schema.Struct({
  title: Label,
  message: Schema.optionalKey(Line),
  /** Names the action, such as "Delete note". */
  button: Label,
  destructive: Schema.optionalKey(Schema.Literal(true)),
});
export type PluginCommandConfirmation = typeof PluginCommandConfirmation.Type;

const Caption = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isNonEmpty(),
  Schema.isMaxLength(48),
);
export const PluginScreenPresentation = Schema.Struct({
  icon: Schema.optionalKey(
    Schema.Literals([
      "person",
      "group",
      "activity",
      "clock",
      "branch",
      "message",
      "check",
      "warning",
      "refresh",
    ]),
  ),
  badge: Schema.optionalKey(Caption),
  status: Schema.optionalKey(
    Schema.Literals(["neutral", "positive", "warning", "negative", "active"]),
  ),
  detail: Schema.optionalKey(Line),
  metrics: Schema.optionalKey(
    Schema.NonEmptyArray(Schema.Struct({ label: Caption, value: Caption })).check(
      Schema.isMaxLength(4),
    ),
  ),
});
export type PluginScreenPresentation = typeof PluginScreenPresentation.Type;

/** A pending request that T3 opens in its own controls, where the user answers it. */
export const PluginScreenRuntimeRequest = Schema.Struct({
  threadId: ThreadId,
  requestId: RuntimeRequestId,
  /** The thread's project, when that is not the screen's own. */
  projectId: Schema.optionalKey(ProjectId),
});
export type PluginScreenRuntimeRequest = typeof PluginScreenRuntimeRequest.Type;

export const PluginScreenItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("text"),
    text: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(32_768)),
    tone: Schema.optionalKey(Schema.Literals(["muted", "danger"])),
    presentation: Schema.optionalKey(PluginScreenPresentation),
  }),
  /** Opens a screen of the same plugin, in the same environment and project. */
  Schema.Struct({
    kind: Schema.Literal("link"),
    label: Line,
    presentation: Schema.optionalKey(PluginScreenPresentation),
    detail: Schema.optionalKey(Line),
    screenId: LocalId,
    parameters: Schema.optionalKey(PluginScreenParameters),
    /**
     * Opens this request instead of the screen. A client that cannot open it, or that was released
     * before this field, follows the link, so the screen must say what waits and where.
     */
    request: Schema.optionalKey(PluginScreenRuntimeRequest),
  }),
  Schema.Struct({
    kind: Schema.Literal("text-input"),
    id: LocalId,
    label: Label,
    placeholder: Schema.optionalKey(Line),
    value: Schema.String.check(Schema.isMaxLength(4096)),
  }),
  Schema.Struct({
    kind: Schema.Literal("toggle"),
    id: LocalId,
    label: Label,
    detail: Schema.optionalKey(Line),
    value: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("choice"),
    id: LocalId,
    label: Label,
    value: Schema.String.check(Schema.isMaxLength(4096)),
    options: Schema.NonEmptyArray(
      Schema.Struct({
        value: Schema.String.check(Schema.isMaxLength(4096)),
        label: Line,
        /** A picker hint only. The plugin still receives the opaque option value it issued. */
        generationModel: Schema.optionalKey(
          Schema.Struct({
            instanceId: ProviderInstanceId,
            model: Schema.String.check(
              Schema.isTrimmed(),
              Schema.isNonEmpty(),
              Schema.isMaxLength(256),
            ),
          }),
        ),
      }),
    ).check(Schema.isMaxLength(64)),
  }),
  /** Reads this screen again with what the inputs hold, over `parameters`. */
  Schema.Struct({
    kind: Schema.Literal("submit"),
    label: Label,
    parameters: Schema.optionalKey(PluginScreenParameters),
  }),
  /**
   * Runs one of the plugin's commands, in the screen's environment and project, with what the inputs
   * hold under `parameters`. The only item that changes anything.
   */
  Schema.Struct({
    kind: Schema.Literal("command"),
    label: Label,
    /** What it acts on, shown when the command asks for confirmation. */
    subject: Schema.optionalKey(Line),
    domainId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
    commandId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
    parameters: Schema.optionalKey(PluginScreenParameters),
  }),
]);
export type PluginScreenItem = typeof PluginScreenItem.Type;

export const PluginScreenView = Schema.Struct({
  /** Optional presentation of the same data, using web/<screenId>.visual.js from this release. */
  visual: Schema.optionalKey(
    Schema.Struct({
      sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
      data: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(32_768)),
    }),
  ),
  /** Replaces the declared title. */
  title: Schema.optionalKey(Label),
  sections: Schema.Array(
    Schema.Struct({
      title: Schema.optionalKey(Label),
      footer: Schema.optionalKey(Line),
      /** A client leaves out the items it does not know. */
      items: ForwardCompatibleUnionArray(PluginScreenItem.members, "kind").check(
        Schema.isMaxLength(256),
      ),
    }),
  ).check(Schema.isMaxLength(32)),
  /**
   * There is more to read. The client shows this view and reads the same screen again with these
   * parameters, until an answer has none or the user stops it. Only for a request with `canContinue`.
   */
  continues: Schema.optionalKey(PluginScreenParameters),
}).check(
  Schema.makeFilter(
    ({ sections }) => {
      const ids = sections.flatMap(({ items }) =>
        items.flatMap((item) => ("id" in item ? [item.id] : [])),
      );
      return new Set(ids).size === ids.length;
    },
    { message: "A plugin screen repeats an input ID." },
  ),
);
export type PluginScreenView = typeof PluginScreenView.Type;

/** `message` is shown to the user. */
export const PluginScreenProblem = Schema.Struct({ message: Line });
export type PluginScreenProblem = typeof PluginScreenProblem.Type;

/** Kept in the command's receipt, so it holds no secret and no text that must be erasable. */
export const PluginScreenCommandResult = Schema.Struct({
  message: Schema.optionalKey(Line),
  /** Leaves the screen, as after deleting what it shows. Otherwise the host reads it again. */
  close: Schema.optionalKey(Schema.Literal(true)),
});
export type PluginScreenCommandResult = typeof PluginScreenCommandResult.Type;
