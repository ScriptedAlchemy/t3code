import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { afterEach, describe, expect, it, rs } from "@rstest/core";

import { appAtomRegistry } from "../../state/atom-registry";
import {
  activateCloudRelayAccount,
  cloudAccountService,
  deactivateCloudRelayAccount,
} from "./cloudAccountService";
import { setAgentAwarenessRelayTokenProvider } from "../agent-awareness/remoteRegistration";
import { requestConnectOnboarding } from "./connectOnboarding";
import { restoreCloudComposerDrafts } from "../../state/use-composer-drafts";

rs.mock("@clerk/expo", () => ({
  ClerkProvider: rs.fn(),
  useAuth: rs.fn(),
}));

rs.mock("@clerk/expo/token-cache", () => ({
  tokenCache: {},
}));

rs.mock("../../lib/runtime", () => ({
  runtime: {
    runPromiseExit: rs.fn(),
  },
}));

rs.mock("../../connection/catalog", () => ({
  environmentCatalog: {
    removeRelayEnvironments: {},
  },
}));

rs.mock("expo-secure-store", () => ({
  getItem: rs.fn(() => null),
  setItem: rs.fn(),
  deleteItemAsync: rs.fn(async () => undefined),
}));

rs.mock("./cloud-drafts", () => ({ removeCloudEnvironments: {} }));
rs.mock("./connectOnboarding", () => ({
  clearConnectOnboardingRequest: rs.fn(),
  requestConnectOnboarding: rs.fn(),
}));
rs.mock("../../state/use-composer-drafts", () => ({
  getComposerCloudAccountId: rs.fn(async () => null),
  restoreCloudComposerDrafts: rs.fn(async () => undefined),
}));

rs.mock("./publicConfig", () => ({
  resolveCloudPublicConfig: rs.fn(() => ({
    clerk: { publishableKey: null },
    relay: { url: null },
  })),
  resolveRelayClerkTokenOptions: rs.fn(),
}));

rs.mock("../agent-awareness/remoteRegistration", () => ({
  releaseAgentAwarenessRelayTokenProvider: rs.fn(),
  setAgentAwarenessRelayTokenProvider: rs.fn(),
  unregisterAgentAwarenessDeviceForCurrentUser: rs.fn(),
}));

type ClerkListener = (resources: { readonly user: { readonly id: string } | null }) => void;

function fakeClerk() {
  const listeners = new Set<ClerkListener>();
  const clerk = {
    session: null,
    addListener: (listener: ClerkListener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as Parameters<typeof cloudAccountService.attach>[0];
  const emit = (userId: string | null) => {
    for (const listener of listeners) listener({ user: userId === null ? null : { id: userId } });
  };
  return { clerk, emit };
}

afterEach(() => {
  deactivateCloudRelayAccount();
  rs.clearAllMocks();
});

describe("CloudAuthProvider relay account isolation", () => {
  it("clears relay and agent-awareness credentials before cleanup can fail", async () => {
    const tokenProvider = async () => "account-1-token";
    activateCloudRelayAccount("account-1", tokenProvider);
    expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1");

    deactivateCloudRelayAccount();
    const cleanup = Promise.reject(new Error("Persistence removal failed.")).catch(() => undefined);

    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();
    expect(rs.mocked(setAgentAwarenessRelayTokenProvider)).toHaveBeenLastCalledWith(null);
    await cleanup;
  });
});

describe("cloudAccountService", () => {
  it("activates the signed-in account once its drafts are restored", async () => {
    const { clerk, emit } = fakeClerk();
    using _detach = { [Symbol.dispose]: cloudAccountService.attach(clerk) };

    emit("account-1");
    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();

    await rs.waitFor(() =>
      expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1"),
    );
    expect(rs.mocked(restoreCloudComposerDrafts)).toHaveBeenCalledWith("account-1");
    // Clerk already had this account on its first emission, so this is not a fresh sign-in.
    expect(rs.mocked(requestConnectOnboarding)).not.toHaveBeenCalled();
  });
});
