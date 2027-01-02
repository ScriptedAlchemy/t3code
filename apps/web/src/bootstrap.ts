import { isGuestPage } from "./guestPage";
import { showBootError, showBootReconnecting } from "./lib/bootError";
import { pageServerAway, preloadChunk, reloadOnChunkLoadError } from "./lib/chunkReloadGuard";

// Safari has no Symbol.dispose, so a lowered `using` finds no disposer there and throws.
for (const name of ["dispose", "asyncDispose"] as const) {
  if (!(name in Symbol)) {
    Object.defineProperty(Symbol, name, { value: Symbol.for(`Symbol.${name}`) });
  }
}

async function readServingSelection(path: string): Promise<unknown> {
  const response = await fetch(new URL(path, window.location.href), {
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(2_000),
  });
  if (
    response.status !== 200 ||
    !response.headers.get("content-type")?.startsWith("application/json")
  )
    return;
  return response.json();
}

async function prepareProviders() {
  const configured = import.meta.env.VITE_T3CODE_PROVIDER_PLUGINS?.trim();
  if (configured) {
    const { initializeFederatedProviderClients } = await import("./federation/providerClients");
    return initializeFederatedProviderClients(configured);
  }
  if (import.meta.env.VITE_HOSTED_APP_CHANNEL) return;

  try {
    const selection = await readServingSelection("/federation/provider-plugins.json");
    if (selection === undefined) return;
    const { initializeInstalledProviderClients } = await import("./federation/providerClients");
    await initializeInstalledProviderClients(selection);
  } catch {
    console.warn("Could not load the installed provider selection.");
  }
}

async function preparePlugins() {
  const ui = import.meta.env.VITE_T3CODE_UI_PLUGINS?.trim();
  const features = import.meta.env.VITE_T3CODE_FEATURE_PLUGINS?.trim();
  const installed =
    features || import.meta.env.VITE_HOSTED_APP_CHANNEL
      ? undefined
      : readServingSelection("/federation/feature-plugins.json").catch(() => {
          console.warn("Could not read the installed feature selection.");
        });
  await prepareProviders();
  if (features) {
    const { initializeFederatedFeaturePlugins } = await import("./federation/featurePlugins");
    return initializeFederatedFeaturePlugins(ui, features);
  }
  const selection = await installed;
  if (selection !== undefined) {
    try {
      const { initializeInstalledFeatures } = await import("./federation/featurePlugins");
      return await initializeInstalledFeatures(ui, selection);
    } catch {
      console.warn("Could not load the installed feature selection.");
    }
  }
  if (ui) {
    const { initializeFederatedUiPlugins } = await import("./federation/uiPlugins");
    return initializeFederatedUiPlugins(ui);
  }
}

const pluginsReady = preparePlugins();
const main = pluginsReady.then(() => import(/* webpackChunkName: "app-main" */ "./main"));
export const boot = main
  .then(({ startup }) => startup)
  .catch((error: unknown) => {
    pageServerAway.subscribe(showBootReconnecting);
    if (!reloadOnChunkLoadError(error)) showBootError(error);
  });

// The hosted page connects to a different origin. Start its normal runtime while the UI loads.
// Leave links with sign-in or pairing data for the app to process first.
if (
  import.meta.env.VITE_HOSTED_APP_CHANNEL &&
  !window.location.hash &&
  !window.location.search &&
  !isGuestPage()
) {
  preloadChunk(async () => {
    await pluginsReady;
    const { startHostedConnection } = await import("./connection/startHostedConnection");
    startHostedConnection(main);
  });
}
