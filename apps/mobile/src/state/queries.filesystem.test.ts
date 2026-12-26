import * as actualGtReactNative from "gt-react-native" with { rstest: "importActual" };
import { sourceGT } from "../i18n/testing.ts";
import { AuthFilesystemReadScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { beforeEach, expect, it, rs } from "@rstest/core";

const state = rs.hoisted(() => ({
  session: null as Pick<AuthSessionState, "authenticated" | "scopes"> | null,
  sessionError: null as string | null,
  phase: "connected" as "connected" | "offline",
  sessionAtom: {},
  searchAtom: {},
  searchRequests: rs.fn(),
}));

rs.mock("react", () => ({
  ...actualReact,
  useCallback: <A>(callback: A) => callback,
  useEffect: () => {},
  useMemo: <A>(factory: () => A) => factory(),
  useState: <A>(value: A) => [value, rs.fn()],
}));
rs.mock("gt-react-native", () => {
  const gt = actualGtReactNative;
  // The testing entry renders the English source with no provider and no React.
  return { ...gt, useGT: () => sourceGT, useMessages: () => gt.mSource };
});
rs.mock("./session", () => ({
  environmentSession: { sessionStateAtom: () => state.sessionAtom },
}));
rs.mock("./presentation", () => ({
  useEnvironmentConnection: () => ({
    isReady: true,
    connection: { phase: state.phase, error: null },
  }),
}));
rs.mock("./pull-requests", () => ({ composerPullRequests: {} }));
rs.mock("./projects", () => ({
  projectEnvironment: {
    searchEntries: (target: unknown) => {
      state.searchRequests(target);
      return state.searchAtom;
    },
  },
}));
rs.mock("./atom-registry", () => ({ appAtomRegistry: {} }));
rs.mock("./orchestration", () => ({ orchestrationEnvironment: {} }));
rs.mock("./threads", () => ({ useEnvironmentThread: rs.fn() }));
rs.mock("./vcs", () => ({ vcsEnvironment: {} }));
rs.mock("./query", () => ({
  useEnvironmentQuery: (atom: unknown) => ({
    data:
      atom === state.sessionAtom
        ? state.session
        : atom === state.searchAtom
          ? { entries: [{ path: "src/index.ts", kind: "file" }] }
          : null,
    error: atom === state.sessionAtom ? state.sessionError : null,
    isPending: atom === state.sessionAtom && state.session === null && state.sessionError === null,
    refresh: rs.fn(),
  }),
}));

import { useComposerPathSearch } from "./queries";
import * as actualReact from "react" with { rstest: "importActual" };

const target = {
  environmentId: EnvironmentId.make("test-environment"),
  cwd: "/repo",
  query: "src",
};

beforeEach(() => {
  state.session = null;
  state.sessionError = null;
  state.phase = "connected";
  state.searchRequests.mockClear();
});

it("keeps a file search pending until its grant loads, then shows matches", () => {
  expect(useComposerPathSearch(target)).toMatchObject({
    entries: [],
    error: null,
    isPending: true,
  });
  state.session = { authenticated: true, scopes: [AuthFilesystemReadScope] };
  expect(useComposerPathSearch(target)).toMatchObject({
    entries: [{ path: "src/index.ts", kind: "file" }],
    error: null,
    isPending: false,
  });
});
