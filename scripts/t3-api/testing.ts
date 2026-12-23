/** `t3_api/testing`: the app's own plugin loader and shares, so a plugin's tests load it as T3 does. */
import * as Feature from "../../apps/server/src/plugins/featureShares.ts";
import * as Artifact from "../../apps/server/src/plugins/nodeArtifact.ts";
import * as Provider from "../../apps/server/src/plugins/providerShares.ts";
import * as Release from "../../apps/server/src/plugins/remoteProviderRelease.ts";
import * as SecretProvider from "../../apps/server/src/plugins/secretProviderShares.ts";
import type * as Published from "./types/testing.ts";

export const featureNodeShares: typeof Published.featureNodeShares = Feature.featureNodeShares;
export const providerNodeShares: typeof Published.providerNodeShares = Provider.providerNodeShares;
export const secretProviderNodeShares: typeof Published.secretProviderNodeShares =
  SecretProvider.secretProviderNodeShares;
export const loadNodePluginArtifact: typeof Published.loadNodePluginArtifact =
  Artifact.loadNodePluginArtifact;
export const fetchRemoteRelease: typeof Published.fetchRemoteRelease = Release.fetchRemoteRelease;
