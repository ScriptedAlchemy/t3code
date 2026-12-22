/** `t3_api/testing`: the app's own plugin loader and shares, so a plugin's tests load it as T3 does. */
export { featureNodeShares } from "../../apps/server/src/plugins/featureShares.ts";
export { loadNodePluginArtifact } from "../../apps/server/src/plugins/nodeArtifact.ts";
export { providerNodeShares } from "../../apps/server/src/plugins/providerShares.ts";
export { fetchRemoteRelease } from "../../apps/server/src/plugins/remoteProviderRelease.ts";
export { secretProviderNodeShares } from "../../apps/server/src/plugins/secretProviderShares.ts";
