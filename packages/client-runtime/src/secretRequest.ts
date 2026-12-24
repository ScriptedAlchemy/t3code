import { errorDisplayMessage } from "./errors/translatable.ts";
import {
  SecretReference,
  SecretReferencePath,
  secretRequestPageUrl,
  type OrchestrationV2TurnItem,
  type SecretProviderId,
  type SecretProviderKind,
  type SecretProviderDescriptor,
  type SecretRequestAnswerInput,
  type ServerConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import { builtInSecretProviderDefinitions } from "@t3tools/secret-provider-definitions/registry";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mSource, msg, type Msg } from "gt-i18n";
import type { M } from "gt-i18n";

export type SecretRequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "secret_request" }
>;

export const secretRequestPrivacyLabel = (
  item: Pick<SecretRequestItem, "delivery" | "browserUse">,
  resolve: M = mSource,
) =>
  // An agent that inspects the page can read a filled field back.
  item.browserUse !== undefined
    ? resolve(msg("Sent to the website"))
    : item.delivery === "file"
      ? resolve(msg("Agent access for 24h"))
      : resolve(msg("Hidden from agent"));

/** A `file` request lets the agent's commands read the value, so its card must not promise more. */
export const secretRequestPrivacyNote = (
  item: Pick<SecretRequestItem, "delivery" | "fields" | "browserUse">,
  resolve: M = mSource,
) =>
  item.browserUse !== undefined
    ? resolve(
        msg(
          "Fills this field once and doesn't submit the form. After that, the website and the agent can read the value.",
        ),
      )
    : item.delivery !== "file"
      ? resolve(msg("Stored securely, never shown to the agent"))
      : item.fields === undefined
        ? resolve(
            msg("Kept out of chat, in a private file this agent's commands can read for 24 hours"),
          )
        : resolve(
            msg("Kept out of chat, in private files this agent's commands can read for 24 hours"),
          );

/**
 * What a browser fill card approves, as the browser host saw it. Empty for every other card.
 * The field's name comes from the page, so it stays apart from the website it is on.
 */
export const secretRequestBrowserTarget = (
  item: Pick<SecretRequestItem, "browserUse">,
  resolve: M = mSource,
): ReadonlyArray<{ readonly label: string; readonly value: string }> =>
  item.browserUse === undefined
    ? []
    : [
        { label: resolve(msg("Website")), value: item.browserUse.origin },
        {
          label: resolve(msg({ context: "an input on a web page" })`Field`),
          value: item.browserUse.fieldName,
        },
      ];

export const secretRequestSaveLabel = (
  item: Pick<SecretRequestItem, "browserUse">,
  resolve: M = mSource,
) => (item.browserUse === undefined ? resolve(msg("Save securely")) : resolve(msg("Approve fill")));

const SECRET_REQUEST_DEFAULT_PLACEHOLDER = msg("Paste the secret");

export interface SecretRequestInput {
  /** Key in the card's values: the field name, or "" for a request without fields. */
  readonly key: string;
  readonly label: string;
  readonly placeholder: string;
  /** Masked, with a toggle to show it. */
  readonly secret: boolean;
  /** May be left empty. */
  readonly optional: boolean;
}

export function secretRequestInputs(
  item: Pick<SecretRequestItem, "label" | "placeholder" | "fields">,
  resolve: M = mSource,
): ReadonlyArray<SecretRequestInput> {
  if (item.fields === undefined) {
    return [
      {
        key: "",
        label: item.label,
        placeholder: item.placeholder ?? resolve(SECRET_REQUEST_DEFAULT_PLACEHOLDER),
        secret: true,
        optional: false,
      },
    ];
  }
  return item.fields.map((field) => {
    const optional = field.optional === true;
    return {
      key: field.name,
      label: optional ? resolve(msg`${{ label: field.label }} (optional)`) : field.label,
      placeholder: field.placeholder ?? "",
      secret: field.secret !== false,
      optional,
    };
  });
}

// Backticks, <angle brackets> and markdown link targets (balanced parentheses allowed) keep their
// exact text; a bare link drops trailing sentence punctuation.
const REASON_LINK =
  /`(https?:\/\/[^`\s]+)`|<(https?:\/\/[^>\s]+)>|\]\((https?:\/\/(?:[^()\s]|\([^()\s]*\))+)\)|(https?:\/\/(?:[^\s<>"'`[\]]|\[[^\s<>"'`[\]]*\])+)/giu;
/** Drops trailing sentence punctuation; a `)` stays when the link opened a matching `(`. */
function trimPunctuation(link: string): string {
  let end = link.length;
  let extraClosers = 0;
  for (const char of link) {
    if (char === "(") extraClosers -= 1;
    if (char === ")") extraClosers += 1;
  }
  while (end > 0 && ".,;:!?)".includes(link[end - 1]!)) {
    if (link[end - 1] === ")") {
      if (extraClosers <= 0) break;
      extraClosers -= 1;
    }
    end -= 1;
  }
  return link.slice(0, end);
}

/** Drops a closing `*` or `_` run only when the same run opened emphasis before the link and is still open. */
function trimEmphasis(link: string, before: string) {
  const run = /(\*{1,3}|_{1,3})$/u.exec(link)?.[1];
  if (run === undefined) return link;
  const escaped = run.replaceAll("*", "\\*");
  // Nested emphasis (`**_url_**`) opens one run right after another.
  const opener = [...before.matchAll(new RegExp(`(?:^|[\\s(*_])${escaped}(?=\\S|$)`, "gu"))].at(-1);
  if (opener === undefined) return link;
  const closed = new RegExp(`\\S${escaped}(?:[\\s.,;:!?)]|$)`, "u").test(
    before.slice(opener.index + opener[0].length),
  );
  return closed ? link : trimPunctuation(link.slice(0, -run.length));
}

function reasonLinks(reason: string) {
  return Array.from(reason.matchAll(REASON_LINK), (match) => {
    const [, ticked, angled, target, bare] = match;
    const start = match.index;
    let link = ticked ?? angled ?? target ?? "";
    if (bare !== undefined) {
      const before = reason.slice(0, start);
      link = trimPunctuation(bare);
      for (
        let next = trimEmphasis(link, before);
        next !== link;
        next = trimEmphasis(link, before)
      ) {
        link = next;
      }
    }
    const end = start + (bare === undefined ? match[0].length : link.length);
    return { start, end, href: secretRequestPageUrl(link)?.href ?? link, target };
  });
}

function requestLink(url: string | undefined, links: ReturnType<typeof reasonLinks>) {
  const first = links[0]?.href;
  const raw = url ?? (links.every((link) => link.href === first) ? first : undefined);
  const page = raw === undefined ? null : secretRequestPageUrl(raw);
  return page === null ? null : { href: page.href, host: page.host };
}

export function secretRequestLink(item: Pick<SecretRequestItem, "url" | "reason">) {
  return requestLink(item.url, item.url === undefined ? reasonLinks(item.reason) : []);
}

/** Match normalized destinations, but split at the original spelling in the reason. */
export function secretRequestReasonParts(item: Pick<SecretRequestItem, "url" | "reason">) {
  const reason = item.reason.trim();
  const links = reasonLinks(reason);
  const link = requestLink(item.url, links);
  if (link === null) return { before: reason, link, after: "" };
  const span = links.find(({ href, end }) => href === link.href && !reason.startsWith("](", end));
  if (span === undefined) return { before: reason === "" ? "" : reason + " ", link, after: "" };
  const after = reason.slice(span.end);
  const before = reason.slice(0, span.start);
  if (span.target !== undefined) {
    const open = before.lastIndexOf("[");
    if (open !== -1) {
      const label = before.slice(open + 1);
      const prefix = before.slice(0, open);
      return label &&
        label.toLowerCase() !== link.host &&
        secretRequestPageUrl(label)?.href !== link.href
        ? { before: prefix + label + " (", link, after: ")" + after }
        : { before: prefix, link, after };
    }
  }
  return { before, link, after };
}

export type SecretRequestDisplay =
  | { readonly kind: "pending" }
  | { readonly kind: "pending-elsewhere"; readonly label: string }
  /** A saved request the agent can no longer use; `end` says why a fresh one is needed. */
  | { readonly kind: "ended"; readonly end: "used" | "expired" | "revoked"; readonly label: string }
  | {
      readonly kind: "answered";
      readonly outcome: "saved" | "declined" | "ended";
      readonly label: string;
    };

const PENDING_DISPLAY: SecretRequestDisplay = { kind: "pending" };

/**
 * `visibility` is the projected row's: a request inherited from another
 * thread (a fork) can only be answered where it was asked.
 */
export function secretRequestDisplay(
  item: Pick<SecretRequestItem, "secretStatus" | "secretEnd" | "fillUncertain" | "browserUse">,
  visibility: "local" | "inherited" | "synthetic",
  resolve: M = mSource,
): SecretRequestDisplay {
  switch (item.secretStatus) {
    case "pending":
      return visibility === "local"
        ? PENDING_DISPLAY
        : {
            kind: "pending-elsewhere",
            label: resolve(msg("Waiting for an answer in the original thread")),
          };
    case "saved":
      return {
        kind: "answered",
        outcome: "saved",
        label:
          item.browserUse === undefined
            ? resolve(msg("Saved securely and kept private"))
            : resolve(msg("Approved for one browser fill")),
      };
    case "declined":
      return { kind: "answered", outcome: "declined", label: resolve(msg("Declined")) };
    case "cancelled":
      switch (item.secretEnd) {
        case "used":
          return {
            kind: "ended",
            end: "used",
            label:
              item.fillUncertain === true
                ? resolve(msg("Sent to the website, but it may not have been accepted"))
                : resolve(msg("Used by the agent")),
          };
        case "expired":
          return {
            kind: "ended",
            end: "expired",
            label:
              item.browserUse === undefined
                ? resolve(msg("Expired. Ask again for a fresh one"))
                : resolve(msg("Time ran out for this browser fill. The agent can ask again")),
          };
        case "revoked":
          return {
            kind: "ended",
            end: "revoked",
            label:
              item.browserUse === undefined
                ? resolve(msg("Revoked. Ask again for a fresh one"))
                : resolve(msg("The page or request changed. The agent can ask again")),
          };
        default:
          return { kind: "answered", outcome: "ended", label: resolve(msg("Request ended")) };
      }
  }
}

/** A configured secret provider a pending card can read its answer from. */
export interface SecretRequestSource {
  readonly id: SecretProviderId;
  readonly kind: SecretProviderKind;
  readonly label: string;
  readonly available: boolean;
  readonly isReference: (reference: string) => boolean;
  readonly referencePlaceholder: string;
  readonly invalidReferenceMessage: string;
}

const NO_SOURCES: ReadonlyArray<SecretRequestSource> = [];
const legacySecretProviderCatalog: ReadonlyArray<SecretProviderDescriptor> =
  builtInSecretProviderDefinitions.definitions.map((definition) => ({
    kind: definition.kind,
    label: definition.label,
    available: true,
    referencePlaceholder: definition.referencePlaceholder,
    invalidReferenceMessage: definition.invalidReferenceMessage,
    configFields: definition.configFields ?? [],
  }));

/** An explicit catalog, including an empty one, is authoritative for that environment. */
export function secretProviderCatalog(
  config: Pick<ServerConfig, "secretProviderCatalog"> | null | undefined,
): ReadonlyArray<SecretProviderDescriptor> {
  return config?.secretProviderCatalog ?? legacySecretProviderCatalog;
}

const isReferencePath = Schema.is(SecretReferencePath);

export function secretProviderReferenceIsValid(kind: string, reference: string): boolean {
  return (
    isReferencePath(reference) &&
    (builtInSecretProviderDefinitions.find(kind)?.isReference(reference) ?? true)
  );
}

// Secret provider packages author descriptor text in English. Keying on that English keeps the
// wire small and never shows a stale translation after a plugin rewords its copy.
const SECRET_PROVIDER_MESSAGES: ReadonlyMap<string, string | Msg> = new Map([
  [
    "Use a 1Password reference like op://vault/item/field.",
    msg`Use a 1Password reference like ${{ example: "op://vault/item/field" }}.`,
  ],
  ["Account", msg({ context: "1Password account setting" })`Account`],
  [
    "The account shorthand, sign-in address without https://, or ID that op account list shows.",
    msg`The account shorthand, sign-in address without ${{ scheme: "https://" }}, or ID that ${{ command: "op account list" }} shows.`,
  ],
]);

/** Secret provider descriptor text in the UI language when it is known; otherwise as authored. */
export function secretProviderText(text: string, resolve: M = mSource): string {
  const translated = SECRET_PROVIDER_MESSAGES.get(text);
  return translated === undefined ? text : resolve(translated);
}
const decodeConfigByKind = new Map(
  builtInSecretProviderDefinitions.definitions.map((definition) => [
    definition.kind,
    Schema.decodeUnknownOption(definition.configSchema),
  ]),
);

/** Empty unless the server accepts references; unavailable catalog entries retain their selection. */
export function secretRequestSources(
  config:
    | Pick<ServerConfig, "secretRequestReferences" | "secretProviderCatalog">
    | null
    | undefined,
  providers: ServerSettings["secretProviders"],
  resolve: M = mSource,
): ReadonlyArray<SecretRequestSource> {
  if (config?.secretRequestReferences !== true) return NO_SOURCES;
  return configuredSecretSources(providers, resolve, config, {
    includeUnavailable: config.secretProviderCatalog !== undefined,
  });
}

export function configuredSecretSources(
  providers: ServerSettings["secretProviders"],
  resolve: M = mSource,
  config?: Pick<ServerConfig, "secretProviderCatalog"> | null,
  options?: { readonly includeUnavailable?: boolean },
): ReadonlyArray<SecretRequestSource> {
  const catalog = secretProviderCatalog(config);
  return (Object.keys(providers) as Array<SecretProviderId>).flatMap((id) => {
    const provider = providers[id];
    if (provider === undefined) return [];
    const definition = catalog.find((candidate) => candidate.kind === provider.kind);
    const legacyConfigValid =
      config?.secretProviderCatalog !== undefined ||
      decodeConfigByKind.get(provider.kind)?.(provider.config)._tag === "Some";
    const available = definition?.available === true && legacyConfigValid;
    if (!available && options?.includeUnavailable !== true) return [];
    return [
      {
        id,
        kind: provider.kind,
        label: provider.label,
        available,
        isReference: (reference: string) =>
          secretProviderReferenceIsValid(provider.kind, reference),
        referencePlaceholder: definition?.referencePlaceholder ?? "",
        invalidReferenceMessage: secretProviderText(
          definition?.invalidReferenceMessage ?? resolve(msg("Enter a valid secret reference.")),
          resolve,
        ),
      },
    ];
  });
}

const decodeSecretReference = Schema.decodeUnknownOption(SecretReference);

/** The reference `text` names, or undefined when it is not `source`'s syntax. */
export function secretRequestReference(
  source: SecretRequestSource,
  text: string,
): SecretReference | undefined {
  const decoded = decodeSecretReference({ provider: source.id, reference: text.trim() });
  return source.available && Option.isSome(decoded) && source.isReference(decoded.value.reference)
    ? decoded.value
    : undefined;
}

/** A card value by input key. Own keys only: a field may be named `constructor`. */
export const secretRequestValue = (values: Readonly<Record<string, string>>, key: string) =>
  Object.hasOwn(values, key) ? (values[key] ?? "") : "";

export type SecretRequestReply =
  /** Keyed by `SecretRequestInput.key`. */
  | { readonly type: "save"; readonly values: Readonly<Record<string, string>> }
  /** Single-value cards only: the server reads it through `source`. */
  | { readonly type: "reference"; readonly source: SecretRequestSource; readonly reference: string }
  | { readonly type: "decline" };

/** Null until every required input (and at least one) has a value, or while a reference is not `source`'s syntax. */
export function secretRequestAnswerInput(
  item: Pick<SecretRequestItem, "id" | "threadId" | "label" | "placeholder" | "fields">,
  answer: SecretRequestReply,
): SecretRequestAnswerInput | null {
  const base = { threadId: item.threadId, turnItemId: item.id };
  if (answer.type === "decline") return { ...base, answer: { type: "decline" } };
  if (answer.type === "reference") {
    const reference =
      item.fields === undefined
        ? secretRequestReference(answer.source, answer.reference)
        : undefined;
    return reference === undefined ? null : { ...base, answer: { type: "reference", reference } };
  }
  const entries: Array<readonly [string, string]> = [];
  for (const input of secretRequestInputs(item)) {
    const value = secretRequestValue(answer.values, input.key).trim();
    if (value.length > 0) entries.push([input.key, value]);
    else if (!input.optional) return null;
  }
  if (entries.length === 0) return null;
  if (item.fields === undefined) {
    return { ...base, answer: { type: "save", secret: entries[0]?.[1] ?? "" } };
  }

  return { ...base, answer: { type: "save", values: Object.fromEntries(entries) } };
}

const USER_FACING_FAILURE_TAGS = new Set(["SecretRequestError", "EnvironmentAuthorizationError"]);

/**
 * Only known server errors pass their message through: anything else (transport or encoding
 * failures) gets the generic copy, so the typed value can never surface in the UI.
 */
export function secretRequestFailureMessage(failure: unknown, resolve: M = mSource): string {
  if (
    typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    typeof failure._tag === "string" &&
    USER_FACING_FAILURE_TAGS.has(failure._tag) &&
    "message" in failure &&
    typeof failure.message === "string" &&
    failure.message.trim().length > 0
  ) {
    if ("reason" in failure && failure.reason === "browser_field_ended")
      return resolve(
        msg("The page changed or time ran out, so nothing was filled. The agent can ask again."),
      );
    return errorDisplayMessage(failure, resolve) ?? failure.message;
  }
  return resolve(msg("Could not answer the request. Try again."));
}
