import { createContext, createElement, use, type ComponentType, type ReactNode } from "react";

import type { FeatureOperation } from "./feature.ts";
import type { FeatureResult } from "./featureClient.ts";
import type { FeatureServiceDefinition, FeatureServiceImplementation } from "./featureServices.ts";
import type {
  NativeComposerToken,
  NativePageParameters,
  NativePluginRelease,
  NativePluginScope,
} from "./nativeRelease.ts";

export interface NativePageController {
  readonly scope: NativePluginScope;
  readonly canInsertComposerToken: boolean;
  readonly openPage: (localId: string, parameters?: NativePageParameters) => boolean;
  readonly insertComposerToken: (token: NativeComposerToken) => boolean;
  readonly back: () => void;
  readonly readServer: <Input, Output, Error>(
    operation: FeatureOperation<Input, Output, Error>,
    input: Input,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<FeatureResult<Output, Error>>;
  /** Calls a service this release declares, in the page's own scope. Ends when the page closes. */
  readonly service: <Input, Output, Error>(
    localId: string,
    definition: FeatureServiceDefinition<Input, Output, Error>,
    input: Input,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<FeatureResult<Output, Error>>;
}

export interface NativePluginPage {
  readonly localId: string;
  readonly Component: ComponentType<{ readonly parameters: NativePageParameters }>;
  readonly decodeParameters?: (input: NativePageParameters) => NativePageParameters;
}

export const nativeApiIdentity = Object.freeze({ version: "1" });

/** Values the plugin imported from the shared singletons; the host compares them by identity. */
export interface NativeRuntimeIdentity {
  readonly react: unknown;
  readonly reactNative: unknown;
  readonly effect: unknown;
}

export interface NativePlugin {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly hostApiVersion: string;
  readonly api: typeof nativeApiIdentity;
  readonly runtime: NativeRuntimeIdentity;
  readonly pages: readonly NativePluginPage[];
  readonly services?: readonly FeatureServiceImplementation[];
}

export function defineNativePlugin(
  release: Pick<NativePluginRelease, "pluginId" | "releaseId" | "hostApiVersion">,
  pages: readonly NativePluginPage[],
  runtime: NativeRuntimeIdentity,
  services: readonly FeatureServiceImplementation[] = [],
): NativePlugin {
  return {
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    hostApiVersion: release.hostApiVersion,
    api: nativeApiIdentity,
    pages,
    runtime,
    services,
  };
}

const NativePageContext = createContext<NativePageController | null>(null);

export function NativePageHost(props: {
  readonly controller: NativePageController;
  readonly children: ReactNode;
}) {
  return createElement(NativePageContext, { value: props.controller }, props.children);
}

export function useNativePage(): NativePageController {
  const controller = use(NativePageContext);
  if (!controller) throw new Error("A native plugin page requires its host controller.");
  return controller;
}

export type {
  NativeComposerToken,
  NativePageParameters,
  NativePluginRelease,
  NativePluginScope,
} from "./nativeRelease.ts";
