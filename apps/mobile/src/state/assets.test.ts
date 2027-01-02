import * as actualT3toolsClientRuntimeStateRuntime from "@t3tools/client-runtime/state/runtime" with {
  rstest: "importActual",
};
import { AuthFilesystemReadScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { beforeEach, expect, it, rs } from "@rstest/core";

const state = rs.hoisted(() => ({
  session: null as Pick<AuthSessionState, "authenticated" | "scopes"> | null,
  phase: "connected" as "connected" | "offline",
  assetAtom: {},
  mint: rs.fn(),
  assetQuery: rs.fn(),
  executeQuery: rs.fn(),
  preparedConnectionAtom: null as unknown,
}));

rs.mock("react", () => ({ useCallback: <A>(callback: A) => callback }));
rs.mock("@effect/atom-react", () => ({
  useAtomMount: () => undefined,
  useAtomSubscribe: () => undefined,
  useAtomValue: (atom: unknown) =>
    atom === state.assetAtom
      ? AsyncResult.success({ relativeUrl: "/api/assets/image.png", expiresAt: 1 })
      : AsyncResult.initial(false),
}));
rs.mock("./session", () => ({
  environmentSession: {
    sessionStateAtom: () => ({}),
    preparedConnectionValueAtom: () => state.preparedConnectionAtom,
  },
  usePreparedConnection: () => ({ _tag: "Some", value: { httpBaseUrl: "https://host.test" } }),
}));
rs.mock("./presentation", () => ({
  useEnvironmentConnection: () => ({
    isReady: true,
    connection: { phase: state.phase, error: null },
  }),
}));
rs.mock("./query", () => ({
  useEnvironmentQuery: () => ({ data: state.session, error: null }),
}));
rs.mock("../lib/launchSettled", () => ({ whenLaunchQuietOnScreen: () => Promise.resolve() }));
rs.mock("./projectClones", () => ({ environmentProjectCloneListAtom: () => null }));
rs.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
rs.mock("../connection/catalog", () => ({
  environmentCatalog: { sessionGenerationAtom: () => null },
}));
rs.mock("@t3tools/client-runtime/state/assets", () => ({
  ...actualT3toolsClientRuntimeStateAssets,
  createAssetEnvironmentAtoms: () => ({ createUrl: state.assetQuery }),
}));
rs.mock("@t3tools/client-runtime/state/runtime", () => ({
  ...actualT3toolsClientRuntimeStateRuntime,
  executeAtomQuery: state.executeQuery,
}));
rs.mock("./use-atom-query-runner", () => ({ useAtomQueryRunner: () => state.mint }));
rs.mock("gt-react-native", () => {
  const gt = actualGtReactNative;
  return { ...gt, useMessages: () => gt.mSource };
});

import { useAssetUrlState } from "./assets";
import * as actualT3toolsClientRuntimeStateAssets from "@t3tools/client-runtime/state/assets" with {
  rstest: "importActual",
};
import * as actualGtReactNative from "gt-react-native" with { rstest: "importActual" };

const environmentId = EnvironmentId.make("asset-environment");
const threadId = ThreadId.make("asset-thread");
const resource = { _tag: "media-file", threadId, path: "/repo/image.png" } as const;

beforeEach(() => {
  state.session = null;
  state.phase = "connected";
  state.assetQuery.mockReset().mockReturnValue(state.assetAtom);
  state.mint
    .mockReset()
    .mockResolvedValue(AsyncResult.success({ relativeUrl: "/api/assets/image.png", expiresAt: 1 }));
});

it.each(["workspace-file"] as const)("keeps %s loading until its file grant resolves", (_tag) => {
  expect(useAssetUrlState(environmentId, { ...resource, _tag })).toEqual({ _tag: "Loading" });
  expect(state.assetQuery).not.toHaveBeenCalled();

  state.session = { authenticated: true, scopes: [AuthFilesystemReadScope] };
  expect(useAssetUrlState(environmentId, { ...resource, _tag })).toEqual({
    _tag: "Success",
    expiresAt: 1,
    url: "https://host.test/api/assets/image.png",
  });
});

it("hides host assets with a denied grant while preserving attachments", () => {
  state.session = { authenticated: true, scopes: [] };
  expect(useAssetUrlState(environmentId, resource)).toEqual({
    _tag: "Failure",
    reason: "missing-file-access",
  });
  expect(state.assetQuery).not.toHaveBeenCalled();
  expect(useAssetUrlState(environmentId, { _tag: "attachment", attachmentId: "upload" })).toEqual({
    _tag: "Success",
    expiresAt: 1,
    url: "https://host.test/api/assets/image.png",
  });
});
