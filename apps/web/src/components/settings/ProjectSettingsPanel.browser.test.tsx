import { RegistryContext } from "@effect/atom-react";
import type {
  DeleteProjectInput,
  UpdateProjectInput,
} from "@t3tools/client-runtime/state/projects";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { WorkspaceListFoldersResult } from "@t3tools/contracts/workspaceFolders";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import { attachBlockedPluginContext } from "../../../test/blockedPluginContext";
import { act, render, type Screen } from "../../../test/render";
import type { Project } from "../../types";

type SessionResult = AsyncResult.AsyncResult<AuthSessionState, Error>;
const state = rs.hoisted(() => ({
  sessions: new Map<EnvironmentId, Atom.Writable<SessionResult>>(),
  projects: [] as Project[],
  refusedFolders: [] as string[],
  update:
    rs.fn<
      (request: {
        environmentId: EnvironmentId;
        input: UpdateProjectInput;
      }) => Promise<AsyncResult.Success<void> | AsyncResult.Failure<void, Error>>
    >(),
  delete:
    rs.fn<
      (request: {
        environmentId: EnvironmentId;
        input: DeleteProjectInput;
      }) => Promise<AsyncResult.Success<void> | AsyncResult.Failure<void, Error>>
    >(),
  confirm: rs.fn<() => Promise<boolean>>(),
  releaseUploads: rs.fn(),
  clearDraft: rs.fn(),
  toast: rs.fn(),
  refreshFavicon: rs.fn(),
}));

// Session grants come from the server; each test drives them through these atoms.
rs.mock(import("@t3tools/client-runtime/state/session"), () => {
  const actual = rs.requireActual<typeof import("@t3tools/client-runtime/state/session")>(
    "@t3tools/client-runtime/state/session",
  );
  return {
    ...actual,
    createEnvironmentSessionAtoms: ((
      ...args: Parameters<typeof actual.createEnvironmentSessionAtoms>
    ) => ({
      ...actual.createEnvironmentSessionAtoms(...args),
      sessionStateAtom: (id: EnvironmentId) => state.sessions.get(id)!,
    })) as typeof actual.createEnvironmentSessionAtoms,
  };
});
rs.mock(import("../../state/assets"), () => ({
  ...rs.requireActual<typeof import("../../state/assets")>("../../state/assets"),
  refreshProjectFaviconUrl: state.refreshFavicon,
}));
rs.mock(import("~/state/environments"), () => ({
  ...rs.requireActual<typeof import("~/state/environments")>("~/state/environments"),
  useEnvironments: (() => ({ environments })) as never,
  readEnvironment: ((id: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === id) ?? null) as never,
  usePrimaryEnvironmentId: () => primaryId,
}));
rs.mock(import("~/state/entities"), () => ({
  ...rs.requireActual<typeof import("~/state/entities")>("~/state/entities"),
  useProjects: (() => state.projects) as never,
  readThreadShells: () => [],
  useServerConfigs: (() =>
    new Map(
      environments.map((environment) => [environment.environmentId, environment.serverConfig]),
    )) as never,
  useProjectOrganizationEnvironmentIds: (() =>
    new Set(
      environments
        .filter(
          (environment) =>
            environment.serverConfig?.environment.capabilities.projectOrganization === true,
        )
        .map((environment) => environment.environmentId),
    )) as never,
  waitForProjectRemoval: async () => true,
}));
rs.mock(import("~/state/filesystem"), () => {
  const actual = rs.requireActual<typeof import("~/state/filesystem")>("~/state/filesystem");
  return {
    ...actual,
    useFilesystemReadAccess: ((id: EnvironmentId) => ({
      ...actual.useFilesystemReadAccess(id),
      ...(state.refusedFolders.length > 0 && { canReadFiles: true }),
    })) as never,
    filesystemEnvironment: {
      ...actual.filesystemEnvironment,
      listFolders: (() => refusedFolderListing) as never,
      scanFolders: (() => missingProjectFile) as never,
    },
  };
});
rs.mock(import("~/state/projects"), () => {
  const actual = rs.requireActual<typeof import("~/state/projects")>("~/state/projects");
  return {
    ...actual,
    projectEnvironment: {
      ...actual.projectEnvironment,
      update: "update",
      delete: "delete",
    } as unknown as typeof actual.projectEnvironment,
  };
});
rs.mock(import("~/state/use-atom-command"), () => ({
  ...rs.requireActual<typeof import("~/state/use-atom-command")>("~/state/use-atom-command"),
  useAtomCommand: ((command: "update" | "delete") => state[command]) as never,
}));
rs.mock(import("~/hooks/useSettings"), () => ({
  ...rs.requireActual<typeof import("~/hooks/useSettings")>("~/hooks/useSettings"),
  useClientSettings: ((selector?: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    selector ? selector(DEFAULT_CLIENT_SETTINGS) : DEFAULT_CLIENT_SETTINGS) as never,
}));
rs.mock(import("~/localApi"), () => ({
  ...rs.requireActual<typeof import("~/localApi")>("~/localApi"),
  readLocalApi: (() => ({ dialogs: { confirm: state.confirm } })) as never,
}));
rs.mock(import("~/lib/composerDraftUploads"), () => ({
  ...rs.requireActual<typeof import("~/lib/composerDraftUploads")>("~/lib/composerDraftUploads"),
  releaseProjectDraftUploads: state.releaseUploads,
}));
// No toaster is mounted in these tests; the guard's error toast is read at this seam.
rs.mock(import("../ui/toast"), () => {
  const actual = {
    ToastProvider: actualToastProvider,
    toastManager: actualToastManager,
    AnchoredToastProvider: actualAnchoredToastProvider,
    anchoredToastManager: actualAnchoredToastManager,
    stackedThreadToast: actualStackedThreadToast,
  };
  return { ...actual, toastManager: { ...actual.toastManager, add: state.toast } };
});
// These sections have separate data sources and their own tests.
rs.mock(import("./ProjectDefaultsSettings"), () => ({
  ...rs.requireActual<typeof import("./ProjectDefaultsSettings")>("./ProjectDefaultsSettings"),
  ProjectDefaultsSettings: (() => null) as never,
}));
rs.mock(import("./ProjectActionsSettings"), () => ({
  ...rs.requireActual<typeof import("./ProjectActionsSettings")>("./ProjectActionsSettings"),
  ProjectActionsSettings: (() => <div data-testid="project-actions" />) as never,
}));

rs.mock(import("../files/projectFilesQueryState"), () => ({
  ...rs.requireActual<typeof import("../files/projectFilesQueryState")>(
    "../files/projectFilesQueryState",
  ),
  getProjectFileQueryAtom: () => missingProjectFile,
}));

import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import { ProjectSettingsPanel } from "./ProjectSettingsPanel";
import { ProjectsSettings } from "./ProjectsSettings";
import { SettingsScopeProvider } from "./SettingsScopeContext";
import { validateSettingsScopeSearch, type SettingsScopeSearch } from "./settingsScope";
import { retainSettingsScope, validateSettingsRouteSearch } from "./settingsScopeNavigation";

import {
  ToastProvider as actualToastProvider,
  toastManager as actualToastManager,
  AnchoredToastProvider as actualAnchoredToastProvider,
  anchoredToastManager as actualAnchoredToastManager,
  stackedThreadToast as actualStackedThreadToast,
} from "../ui/toast" with { rstest: "importActual" };

import { asLocator, pressKeys } from "../../../test/browserActions";

const primaryId = EnvironmentId.make("primary");
const remoteId = EnvironmentId.make("remote");
const instanceId = ProviderInstanceId.make("codex");
const environments = [primaryId, remoteId].map((environmentId) => ({
  environmentId,
  label: environmentId,
  connection: { phase: "connected" },
  serverConfig: {
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    settings: DEFAULT_SERVER_SETTINGS,
    environment: { platform: { machine: "server" }, capabilities: { projectOrganization: true } },
  },
}));
const session = (scopes: ReadonlyArray<AuthEnvironmentScope>): AuthSessionState => ({
  authenticated: true,
  scopes,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["bearer-access-token"],
    sessionCookieName: "t3_session",
  },
});
const writable = () => AsyncResult.success(session([AuthOrchestrationOperateScope]));
const missingProjectFile = Atom.make(AsyncResult.initial<never, never>());
const refusedFolderListing = Atom.make(() =>
  AsyncResult.success<WorkspaceListFoldersResult>({
    folders: [],
    pluginRefusedFolders: state.refusedFolders,
  }),
);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function setup() {
  rs.clearAllMocks();
  state.sessions.clear();
  state.refusedFolders = [];
  for (const id of [primaryId, remoteId])
    state.sessions.set(id, Atom.make<SessionResult>(writable()).pipe(Atom.keepAlive));
  state.projects = [primaryId, remoteId].map((environmentId) => ({
    id: ProjectId.make(`project-${environmentId}`),
    environmentId,
    title: "Shared repo",
    workspaceRoot: `/work/${environmentId}`,
    repositoryIdentity: {
      canonicalKey: "github.com/example/shared-repo",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/example/shared-repo.git",
      },
    },
    defaultModelSelection: { instanceId, model: "gpt-5-codex" },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  }));
  state.update.mockImplementation(async ({ environmentId, input }) => {
    const { projectId, ...updates } = input;
    const patch = Object.fromEntries(
      Object.entries(updates).filter(([, value]) => value !== undefined),
    ) as Partial<Project>;
    state.projects = state.projects.map((project) =>
      project.environmentId === environmentId && project.id === projectId
        ? { ...project, ...patch }
        : project,
    );
    return AsyncResult.success(undefined);
  });
  state.delete.mockResolvedValue(AsyncResult.success(undefined));
  state.confirm.mockResolvedValue(true);
  useComposerDraftStore.setState({ clearProjectDraftThreadId: state.clearDraft });
}

function projectKey() {
  return buildSidebarProjectSnapshots({
    projects: state.projects,
    settings: DEFAULT_CLIENT_SETTINGS,
    primaryEnvironmentId: primaryId,
    resolveEnvironmentLabel: (id) => id,
  })[0]!.projectKey;
}

async function mountPanel(search: Omit<SettingsScopeSearch, "project"> = {}) {
  const key = projectKey();
  const rootRoute = createRootRoute();
  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "settings",
    validateSearch: validateSettingsRouteSearch,
    search: { middlewares: [retainSettingsScope] },
  });
  const projectsRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: "projects",
    component: () => (
      <ProjectSettingsPanel
        projectKey={key}
        environmentId={search.machine ? EnvironmentId.make(search.machine) : null}
        checkoutKey={search.checkout ?? null}
      />
    ),
  });
  const query = new URLSearchParams({ project: key });
  for (const [name, value] of Object.entries(search)) {
    if (value !== undefined) query.set(name, value);
  }
  const router = createRouter({
    routeTree: rootRoute.addChildren([settingsRoute.addChildren([projectsRoute])]),
    history: createMemoryHistory({ initialEntries: [`/settings/projects?${query}`] }),
  });
  await router.load();
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    // The panel's own route tree validates settings search params, which the default router lacks.
    await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <RouterProvider router={router} />
      </RegistryContext.Provider>,
      { router: false },
    ),
  );
  await rs.waitFor(() => expect(nameInput(screen)).not.toBeNull());
  stack.move();
  return { ...screen, router };
}

async function mountSettings(search: SettingsScopeSearch) {
  const searchParams = new URLSearchParams(
    Object.entries(search).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]])),
  );
  const route = createRootRoute({
    validateSearch: validateSettingsScopeSearch,
    component: () => (
      <SettingsScopeProvider
        search={route.useSearch()}
        onChange={(next) => void router.navigate({ to: "/settings/projects", search: () => next })}
      >
        <ProjectsSettings />
      </SettingsScopeProvider>
    ),
  });
  const router = createRouter({
    routeTree: route,
    history: createMemoryHistory({
      initialEntries: [`/settings/projects?${searchParams.toString()}`],
    }),
  });
  await router.load();
  // The settings route tree above validates scope search params, which the default router lacks.
  const screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>,
    { router: false },
  );
  return { ...screen, router };
}

const nameInput = (screen: Screen) =>
  screen.container.querySelector<HTMLInputElement>('[aria-label="Project name"]')!;
const removeCheckout = (screen: Screen, root: string) =>
  screen.container.querySelector<HTMLButtonElement>(`[aria-label="Remove checkout ${root}"]`)!;
const removeAll = (screen: Screen) =>
  [...screen.container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Remove all entries"),
  )!;

async function grant(id: EnvironmentId, result: SessionResult) {
  await act(async () => appAtomRegistry.set(state.sessions.get(id)!, result));
}

async function rename(screen: Screen, title: string) {
  await asLocator(nameInput(screen)).fill(title);
  await pressKeys("{Enter}");
}

// The recheck reports the denial by toast; seeing it proves the recheck ran.
async function expectProjectAccessDeniedToast(title: string) {
  await rs.waitFor(() =>
    expect(state.toast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        title,
        description: "This connection cannot change projects in remote.",
      }),
    ),
  );
  expect(state.toast).toHaveBeenCalledOnce();
}

describe("project organization", () => {
  it("archives the checkout on every machine while one machine is picked", async () => {
    setup();
    await using _screen = await mountPanel({ machine: primaryId });
    await page.getByRole("button", { name: "Archive" }).click();
    await rs.waitFor(() => expect(state.update).toHaveBeenCalledTimes(2));
    expect(
      state.update.mock.calls.map(([request]) => [request.environmentId, request.input.archived]),
    ).toEqual([
      [primaryId, true],
      [remoteId, true],
    ]);
  });
});

describe("project settings permissions", () => {
  it("disables shared edits when any member lacks project access", async () => {
    setup();
    await grant(remoteId, AsyncResult.success(session([AuthSettingsWriteScope])));
    await using screen = await mountPanel();

    expect(nameInput(screen).disabled).toBe(true);
    expect(removeAll(screen).disabled).toBe(true);
    expect(screen.container.textContent).toContain(
      "Shared settings require permission to change every checkout in this group.",
    );
    expect(state.update).not.toHaveBeenCalled();
  });

  it("renames every member when all have project access without settings access", async () => {
    setup();
    await using screen = await mountPanel();
    await rename(screen, "Renamed");
    expect(state.update.mock.calls.map(([request]) => request.environmentId)).toEqual([
      primaryId,
      remoteId,
    ]);
    expect(nameInput(screen).value).toBe("Renamed");
  });

  it("stops before the next member if its grant is revoked during an earlier update", async () => {
    setup();
    const firstUpdate = deferred<AsyncResult.Success<void>>();
    state.update.mockReturnValueOnce(firstUpdate.promise);
    await using screen = await mountPanel();
    await rename(screen, "Renamed");
    expect(state.update).toHaveBeenCalledOnce();

    await grant(remoteId, AsyncResult.success(session([])));
    await act(async () => {
      firstUpdate.resolve(AsyncResult.success(undefined));
      await firstUpdate.promise;
    });
    await expectProjectAccessDeniedToast("Failed to rename project");
    expect(state.update).toHaveBeenCalledOnce();
    expect(state.update.mock.calls[0]![0].environmentId).toBe(primaryId);
  });

  it("disables removal for a checkout whose project grant is missing", async () => {
    setup();
    await grant(remoteId, AsyncResult.success(session([])));
    await using screen = await mountPanel();
    expect(removeCheckout(screen, "/work/remote").disabled).toBe(true);
    expect(removeCheckout(screen, "/work/primary").disabled).toBe(false);
  });

  it("removes a writable checkout while removal of the mixed group stays denied", async () => {
    setup();
    await grant(remoteId, AsyncResult.success(session([])));
    await using screen = await mountPanel();
    const initialHref = screen.router.state.location.href;
    expect(removeAll(screen).disabled).toBe(true);

    await asLocator(removeCheckout(screen, "/work/primary")).click();
    await rs.waitFor(() => expect(state.delete).toHaveBeenCalledOnce());
    expect(state.delete).toHaveBeenCalledWith({
      environmentId: primaryId,
      input: { projectId: state.projects[0]!.id, force: true },
    });
    await rs.waitFor(() => expect(state.releaseUploads).toHaveBeenCalledOnce());
    expect(state.clearDraft).toHaveBeenCalledOnce();
    expect(screen.router.state.location.href).toBe(initialHref);
  });

  it("does not navigate when removal finishes after leaving for another project", async () => {
    setup();
    state.projects = [state.projects[0]!];
    const deletion = deferred<AsyncResult.Success<void>>();
    state.delete.mockReturnValueOnce(deletion.promise);
    await using screen = await mountPanel();

    await page.getByRole("button", { name: "Remove project" }).click();
    await rs.waitFor(() => expect(state.delete).toHaveBeenCalledOnce());
    await screen.router.navigate({ to: "/settings/projects", search: { project: "another" } });
    await act(async () => deletion.resolve(AsyncResult.success(undefined)));

    await rs.waitFor(() => expect(state.releaseUploads).toHaveBeenCalledOnce());
    await rs.waitFor(() =>
      expect(screen.router.state.location.search).toEqual({ project: "another" }),
    );
  });

  it("moves a draft on the removed checkout to a remaining checkout of the group", async () => {
    setup();
    const draftId = DraftId.make("draft-handed-off");
    const [primaryProject, remoteProject] = state.projects;
    const drafts = useComposerDraftStore.getState();
    drafts.setLogicalProjectDraftThreadId(
      "github.com/example/shared-repo",
      scopeProjectRef(primaryId, primaryProject!.id),
      draftId,
    );
    // "Add to another machine" hands the open draft to the new checkout this way.
    drafts.setDraftThreadContext(draftId, {
      projectRef: scopeProjectRef(remoteId, remoteProject!.id),
      environmentSelection: "manual",
      loadBalancedEnvironmentId: null,
    });
    drafts.setPrompt(draftId, "keep this prompt");
    const groupDraftId = DraftId.make("draft-in-group");
    drafts.setLogicalProjectDraftThreadId(
      "github.com/example/shared-repo",
      scopeProjectRef(remoteId, remoteProject!.id),
      groupDraftId,
      { group: { id: "release", name: "Release work" } },
    );
    drafts.setPrompt(groupDraftId, "keep this group prompt");
    let ownerAtRelease: EnvironmentId | undefined;
    state.releaseUploads.mockImplementationOnce(() => {
      ownerAtRelease = drafts.getDraftSession(draftId)?.environmentId;
    });
    await using screen = await mountPanel();

    await asLocator(removeCheckout(screen, "/work/remote")).click();
    await rs.waitFor(() => expect(state.releaseUploads).toHaveBeenCalledOnce());

    // Released any earlier, the draft's files would go with the checkout.
    expect(ownerAtRelease).toBe(primaryId);
    for (const [id, prompt] of [
      [draftId, "keep this prompt"],
      [groupDraftId, "keep this group prompt"],
    ] as const) {
      expect(useComposerDraftStore.getState().getDraftSession(id)).toMatchObject({
        environmentId: primaryId,
        projectId: primaryProject!.id,
      });
      expect(useComposerDraftStore.getState().getComposerDraft(id)?.prompt).toBe(prompt);
    }
  });

  it("keeps a checkout whose draft cannot move until its plugin context is removed", async () => {
    setup();
    const draftId = DraftId.make("draft-refused");
    const remoteRef = scopeProjectRef(remoteId, state.projects[1]!.id);
    const drafts = useComposerDraftStore.getState();
    drafts.setLogicalProjectDraftThreadId("github.com/example/shared-repo", remoteRef, draftId);
    const session = drafts.getDraftSession(draftId);
    // The context arrives while the removal is being confirmed.
    state.confirm.mockImplementationOnce(async () => {
      attachBlockedPluginContext(draftId, remoteRef);
      return true;
    });
    await using screen = await mountPanel();

    await asLocator(removeCheckout(screen, "/work/remote")).click();
    await rs.waitFor(() =>
      expect(state.toast).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: "error", title: "Failed to remove project" }),
      ),
    );
    expect(state.delete).not.toHaveBeenCalled();
    expect(state.releaseUploads).not.toHaveBeenCalled();
    expect(state.clearDraft).not.toHaveBeenCalled();
    expect(drafts.getDraftSession(draftId)).toBe(session);
    expect(drafts.getComposerDraft(draftId)?.extensionContexts).toHaveLength(1);

    drafts.setPrompt(draftId, "Review");
    await asLocator(removeCheckout(screen, "/work/remote")).click();
    await rs.waitFor(() => expect(state.clearDraft).toHaveBeenCalledOnce());
    expect(state.delete).toHaveBeenCalledOnce();
    expect(drafts.getDraftSession(draftId)?.environmentId).toBe(primaryId);
    expect(drafts.getComposerDraft(draftId)?.prompt).toBe("Review");
  });

  it("keeps a removed checkout's draft when removing the rest of the project fails", async () => {
    setup();
    const draftId = DraftId.make("draft-partial-removal");
    const [primaryProject, remoteProject] = state.projects;
    const drafts = useComposerDraftStore.getState();
    drafts.setLogicalProjectDraftThreadId(
      "github.com/example/shared-repo",
      scopeProjectRef(primaryId, primaryProject!.id),
      draftId,
    );
    drafts.setPrompt(draftId, "keep this prompt");
    state.delete.mockImplementation(async ({ environmentId }) =>
      environmentId === primaryId
        ? AsyncResult.success(undefined)
        : AsyncResult.failure(Cause.fail(new Error("Disconnected"))),
    );
    await using screen = await mountPanel();

    await asLocator(removeAll(screen)).click();
    await rs.waitFor(() => expect(state.releaseUploads).toHaveBeenCalledOnce());

    expect(state.delete).toHaveBeenCalledTimes(2);
    expect(drafts.getDraftSession(draftId)).toMatchObject({
      environmentId: remoteId,
      projectId: remoteProject!.id,
    });
    expect(drafts.getComposerDraft(draftId)?.prompt).toBe("keep this prompt");
  });

  it("rechecks every removal target after confirmation before deleting or clearing drafts", async () => {
    setup();
    const confirmed = deferred<boolean>();
    state.confirm.mockReturnValueOnce(confirmed.promise);
    await using screen = await mountPanel();
    await asLocator(removeAll(screen)).click();
    expect(state.confirm).toHaveBeenCalledOnce();

    await grant(remoteId, AsyncResult.success(session([])));
    await act(async () => {
      confirmed.resolve(true);
      await confirmed.promise;
    });
    await expectProjectAccessDeniedToast("Failed to remove project");
    expect(state.delete).not.toHaveBeenCalled();
    expect(state.releaseUploads).not.toHaveBeenCalled();
    expect(state.clearDraft).not.toHaveBeenCalled();
  });

  it("does not save an edit whose grant was revoked mid-edit, and recovers when restored", async () => {
    setup();
    await using screen = await mountPanel();
    await asLocator(nameInput(screen)).fill("Renamed");
    await grant(remoteId, AsyncResult.success(session([])));
    // Chromium takes focus off a newly disabled input without firing blur. Send the
    // focusout so the save attempt runs and hits the same recheck as a real blur.
    await act(async () => {
      nameInput(screen).dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    await expectProjectAccessDeniedToast("Failed to rename project");
    expect(state.update).not.toHaveBeenCalled();
    expect(nameInput(screen).disabled).toBe(true);

    await grant(remoteId, writable());
    expect(nameInput(screen).disabled).toBe(false);
    await rename(screen, "Recovered");
    await rs.waitFor(() => expect(state.update).toHaveBeenCalledTimes(2));
    expect(nameInput(screen).value).toBe("Recovered");
  });

  it.each([
    ["loading", () => AsyncResult.initial<AuthSessionState, Error>(), false],
    [
      "failed",
      () => AsyncResult.failure<AuthSessionState, Error>(Cause.fail(new Error("Disconnected"))),
      false,
    ],
    ["refreshing", () => AsyncResult.waiting(writable()), true],
  ] as const)(
    "uses the current grant while a member's session is %s",
    async (_state, result, allowed) => {
      setup();
      await grant(remoteId, result());
      await using screen = await mountPanel();
      expect(nameInput(screen).disabled).toBe(!allowed);
      if (!allowed) return;
      await rename(screen, "Renamed");
      expect(state.update).toHaveBeenCalledTimes(2);
    },
  );
});

describe("project settings scope", () => {
  it("lists only the selected environment's projects and keeps it when one is opened", async () => {
    setup();
    const [primaryProject, remoteProject] = state.projects;
    state.projects = [
      primaryProject!,
      {
        ...remoteProject!,
        title: "Remote only",
        repositoryIdentity: null,
      },
    ];
    await using screen = await mountSettings({ machine: primaryId });

    await expect.element(page.getByRole("button", { name: /^Shared repo/ })).toBeVisible();
    await expect.element(page.getByRole("button", { name: /^Remote only/ })).not.toBeAttached();

    await page.getByRole("button", { name: /^Shared repo/ }).click();
    await rs.waitFor(() =>
      expect(screen.router.state.location.search).toEqual({
        project: projectKey(),
        machine: primaryId,
      }),
    );
  });

  it("names a folder plugins were refused and how to repair it", async () => {
    setup();
    state.projects = state.projects.slice(0, 1);
    state.refusedFolders = ["/work/moved"];
    await grant(
      primaryId,
      AsyncResult.success(session([AuthOrchestrationOperateScope, AuthFilesystemReadScope])),
    );
    await using _screen = await mountPanel();

    const alert = page.getByRole("alert").filter({ hasText: "/work/moved" });
    await expect.element(alert).toBeVisible();
    await expect
      .element(alert)
      .toContainText(
        "Plugins cannot read /work/moved. Its .git points to a repository that does not name this folder. If you moved a worktree, run git worktree repair in the folder. If its Git directory is stored elsewhere, set core.worktree to the folder.",
      );
  });

  it("reaches each checkout on one environment and returns to all of them", async () => {
    setup();
    const [first] = state.projects;
    state.projects = [
      { ...first!, id: ProjectId.make("clone-a"), workspaceRoot: "/work/clone-a" },
      { ...first!, id: ProjectId.make("clone-b"), workspaceRoot: "/work/clone-b" },
    ];
    const key = projectKey();
    await using screen = await mountSettings({ project: key, machine: primaryId });

    await page.getByRole("button", { name: "Checkout scope: All checkouts" }).click();
    await page.getByRole("menuitemradio", { name: /clone-b/ }).click();

    await expect
      .element(page.getByRole("button", { name: "Checkout scope: clone-b" }))
      .toBeVisible();
    expect(screen.router.state.location.search).toMatchObject({
      project: key,
      machine: primaryId,
      checkout: expect.stringContaining("clone-b"),
    });

    await page.getByRole("button", { name: "Checkout scope: clone-b" }).click();
    await page.getByRole("menuitemradio", { name: "All checkouts" }).click();

    await rs.waitFor(() =>
      expect(screen.router.state.location.search).toEqual({ project: key, machine: primaryId }),
    );
  });
});
