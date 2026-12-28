import type {
  PluginCommandError,
  PluginOperationError,
  PluginProjectCollectionWatchFrame,
  PluginSubscriptionError,
} from "@t3tools/contracts/plugins";
import type { ProjectCodeSymbol } from "@t3tools/contracts/projectCode";
import type {
  ThreadPolicyOperationError,
  ThreadPolicyRebindResult,
  ThreadPolicyRecoveryResult,
  ThreadPolicyRefusal,
  ThreadPolicySelection,
  ThreadPolicyState,
} from "@t3tools/contracts/threadPolicy";
import { createContext, createElement, useContext, type ReactNode } from "react";

import type { FeatureOperation, FeaturePluginIdentity } from "./feature.ts";
import type { FeatureDomainCommandDefinition } from "./featureDomain.ts";
import type { FeatureServiceDefinition } from "./featureServices.ts";
import type { FeatureSubscription, FeatureSubscriptionOptions } from "./featureSubscription.ts";

export interface FeatureScope {
  readonly environmentId: string;
  readonly projectId: string;
  readonly threadId: string;
}

/** A project-scoped operation names its project and no thread. */
export interface FeatureProjectScope {
  readonly type: "project";
  readonly environmentId: string;
  readonly projectId: string;
}

/** An environment-scoped operation names no project and no thread. */
export interface FeatureEnvironmentScope {
  readonly type: "environment";
  readonly environmentId: string;
}

export type FeatureReadScope = FeatureScope | FeatureProjectScope;
export type FeatureInvocationScope = FeatureReadScope | FeatureEnvironmentScope;

export type FeatureFailureCode = PluginOperationError["code"] | "cancelled";

export type FeatureResult<Output, Error> =
  | { readonly ok: true; readonly value: Output }
  | {
      readonly ok: false;
      readonly code: FeatureFailureCode;
      readonly retryable: boolean;
      readonly pluginError?: Error;
    };

/** Settles only when the watch ends: cancelled, failed, or refused. */
export type FeatureSubscriptionResult =
  | { readonly ok: true; readonly value: void }
  | {
      readonly ok: false;
      readonly code: FeatureFailureCode | PluginSubscriptionError["code"];
      readonly retryable: boolean;
    };

export type FeatureProjectCollectionUpdate = PluginProjectCollectionWatchFrame;

export interface FeatureProjectCollectionWatchOptions {
  readonly scope: FeatureReadScope;
  readonly signal?: AbortSignal;
  readonly cursor?: string;
  /**
   * Apply updates before returning, and honor the attempt signal on asynchronous work.
   * Snapshot and resume carry the latest revision (including zero for an empty collection).
   * Live updates may skip intermediate revisions. Resync discards the cursor and starts over.
   */
  readonly onUpdate: (
    update: FeatureProjectCollectionUpdate,
    context: { readonly signal: AbortSignal },
  ) => void | Promise<void>;
}

export type FeatureAvailability =
  | { readonly available: true }
  | {
      readonly available: false;
      readonly code: "unavailable" | "incompatible" | "invalid-scope" | "forbidden";
    };

export interface FeatureInvocationOptions<Scope extends FeatureInvocationScope = FeatureReadScope> {
  readonly scope: Scope;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
}

export interface FeatureCommandOptions extends FeatureInvocationOptions<FeatureInvocationScope> {
  /**
   * Reuse this ID and input to recover an uncertain response. A new ID is a new mutation.
   * T3 reserves `feature-` followed by 64 lowercase hex digits for its own IDs and refuses it here.
   */
  readonly commandId: string;
  /** Set after the user agreed to what the command's `confirm` declares. T3 refuses it otherwise. */
  readonly confirmed?: true;
  readonly expectedRevision?: number;
}

export interface FeatureThreadPolicyRebindRequest {
  readonly scope: FeatureScope;
  readonly commandId: string;
  readonly expectedBindingRevision: number;
  readonly selection: ThreadPolicySelection;
}

export type FeatureThreadPolicyRequestOptions = Pick<
  FeatureInvocationOptions,
  "signal" | "deadlineMs"
>;

export type FeatureThreadPolicyResult<Value> =
  | { readonly ok: true; readonly value: Value }
  | {
      readonly ok: false;
      readonly code: ThreadPolicyOperationError["code"] | "cancelled" | "deadline";
      readonly retryable: boolean;
      readonly uncertain: boolean;
      readonly refusal?: ThreadPolicyRefusal;
    };

export interface FeatureThreadPolicyClient {
  readonly availability: (
    scope: FeatureScope,
    action: "read" | "rebind" | "recover",
  ) => FeatureAvailability;
  readonly read: (
    options: FeatureInvocationOptions & {
      readonly beforeRevision?: number;
      readonly limit?: number;
    },
  ) => Promise<FeatureThreadPolicyResult<ThreadPolicyState>>;
  readonly rebind: (
    request: FeatureThreadPolicyRebindRequest,
    options?: FeatureThreadPolicyRequestOptions,
  ) => Promise<FeatureThreadPolicyResult<ThreadPolicyRebindResult>>;
  /** Recovery only reads a receipt; retrying a missing command requires a separate rebind call. */
  readonly recover: (
    request: FeatureThreadPolicyRebindRequest,
    options?: FeatureThreadPolicyRequestOptions,
  ) => Promise<FeatureThreadPolicyResult<ThreadPolicyRecoveryResult>>;
}

export type FeatureCommandResult<Output, Error> =
  | {
      readonly ok: true;
      readonly commandId: string;
      readonly value: Output;
      readonly revision: number;
      readonly replayed: boolean;
    }
  | {
      readonly ok: false;
      readonly commandId: string;
      readonly code: PluginCommandError["code"];
      readonly retryable: boolean;
      readonly uncertain: boolean;
      readonly pluginError?: Error;
    };

export interface ProjectSymbolSearchResult {
  readonly symbols: ReadonlyArray<Pick<ProjectCodeSymbol, "name" | "kind" | "path" | "startLine">>;
  readonly indexNotice?: string;
}

export interface ProjectSymbolSearch {
  readonly checkoutDescription: string;
  readonly search: (text: string, signal: AbortSignal) => Promise<ProjectSymbolSearchResult | null>;
}

export interface FeatureClient {
  readonly projectSymbolSearch?: ProjectSymbolSearch;
  /**
   * Calls a web service the named plugin declared for the mounted scope. `localId` is the alias
   * the plugin declared for the dependency, and only a web provider can satisfy it. Present only
   * inside a mounted contribution; server data stays behind the authorized operation RPC.
   */
  readonly service?: <Input, Output, Error>(
    pluginId: string,
    localId: string,
    definition: FeatureServiceDefinition<Input, Output, Error>,
    input: Input,
  ) => Promise<FeatureResult<Output, Error>>;
  readonly subscriptionAvailability: (
    identity: FeaturePluginIdentity,
    subscription: Pick<FeatureSubscription<unknown>, "localId" | "version" | "domainId">,
    scope: FeatureScope,
  ) => FeatureAvailability;
  /** Follows one domain across reconnects, resuming from the last applied cursor. */
  readonly watch: <State>(
    identity: FeaturePluginIdentity,
    subscription: FeatureSubscription<State>,
    options: FeatureSubscriptionOptions<State>,
  ) => Promise<FeatureSubscriptionResult>;
  readonly projectCollectionAvailability: (
    identity: FeaturePluginIdentity,
    collectionId: string,
    scope: FeatureReadScope,
  ) => FeatureAvailability;
  /** Watches a declared collection for a release that requires projectStorageWatch. */
  readonly watchProjectCollection: (
    identity: FeaturePluginIdentity,
    collectionId: string,
    options: FeatureProjectCollectionWatchOptions,
  ) => Promise<FeatureSubscriptionResult>;
  readonly threadPolicy: FeatureThreadPolicyClient;
  readonly commandAvailability: (
    identity: FeaturePluginIdentity,
    domainId: string,
    command: Pick<
      FeatureDomainCommandDefinition<unknown, unknown, unknown>,
      "localId" | "version" | "scope"
    >,
    scope: FeatureInvocationScope,
  ) => FeatureAvailability;
  readonly command: <Input, Output, Error>(
    identity: FeaturePluginIdentity,
    domainId: string,
    command: FeatureDomainCommandDefinition<Input, Output, Error>,
    input: Input,
    options: FeatureCommandOptions,
  ) => Promise<FeatureCommandResult<Output, Error>>;
  readonly availability: (
    identity: FeaturePluginIdentity,
    operation: Pick<
      FeatureOperation<unknown, unknown, unknown>,
      "localId" | "version" | "scope" | "access" | "requiresCheckout"
    >,
    scope: FeatureInvocationScope,
  ) => FeatureAvailability;
  readonly invoke: <Input, Output, Error>(
    identity: FeaturePluginIdentity,
    operation: FeatureOperation<Input, Output, Error>,
    input: Input,
    options: FeatureInvocationOptions<FeatureInvocationScope>,
  ) => Promise<FeatureResult<Output, Error>>;
}

const FeatureClientContext = createContext<FeatureClient | null>(null);

export function FeatureClientProvider(props: {
  readonly client: FeatureClient;
  readonly children?: ReactNode;
}) {
  return createElement(FeatureClientContext, { value: props.client }, props.children);
}

export function useFeatureClient(): FeatureClient {
  const client = useContext(FeatureClientContext);
  if (client === null) throw new Error("Feature operations require a host feature client.");
  return client;
}
