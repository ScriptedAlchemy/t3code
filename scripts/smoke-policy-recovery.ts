// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-timers -- standalone launch harness controls the packaged app and Playwright with plain deadlines
// Launches a packaged desktop app three times over one T3 home: with a thread's routing plugin
// available, with its code missing, and with it restored. Work and approvals the first launch
// leaves unfinished must survive exactly, and Stop and Decline must work without the plugin.
// A fourth launch installs six other plugins. One conversation uses five of them, and the sixth
// opens pending approvals by keyboard in this app and in a browser paired with its server.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";

import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { BUILTIN_CHAT_POLICY_BINDING } from "@t3tools/contracts/threadPolicy";
import { draftButton } from "@t3tools/plugin-thread-context/draft-metadata";
import {
  policyRecoveryFollowUp,
  policyRecoveryPrompts,
  policyRecoveryRelease,
  policyRecoverySummary,
} from "@t3tools/plugin-thread-context/policy-recovery-metadata";
import * as Effect from "effect/Effect";
import { chromium, type Browser, type Page } from "playwright-core";

import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { serveThreadContextArtifacts } from "../examples/plugin-thread-context/scripts/artifacts.ts";
import { serveFixtureArtifacts } from "../examples/provider-fixture/scripts/artifacts.ts";
import {
  conversationServerPlugins,
  installConversationPlugins,
} from "./lib/conversationPlugins.ts";
import {
  checkPolicyRecovery,
  completionNotices,
  policyRecoverySelection,
  providerStarts,
  runIdentity,
  unrelatedPrompt,
  type PolicyRecoveryBaseline,
  type PolicyRecoveryObservation,
  type PolicyRecoveryStage,
} from "./lib/policyRecoveryChecks.ts";
import {
  connectPolicyRecoveryClient,
  type PolicyRecoveryClient,
} from "./lib/policyRecoveryClient.ts";

import {
  checkContextDeliveries,
  readContextDeliveries,
  runPluginConversation,
} from "./lib/pluginConversation.ts";

import { checkRequestNavigation } from "./lib/requestNavigation.ts";

const STEP_TIMEOUT_MS = 60_000;
const { values } = NodeUtil.parseArgs({
  options: {
    executable: { type: "string" },
    "artifacts-dir": { type: "string" },
  },
});
if (!values.executable)
  throw new Error(
    "Usage: smoke-policy-recovery.ts --executable <packaged app> [--artifacts-dir <dir>]",
  );
const executable = NodePath.resolve(values.executable);
const artifactsDir = NodePath.resolve(values["artifacts-dir"] ?? "policy-recovery-check");
const executableDir = NodePath.dirname(executable);
const resourcesDir = NodePath.join(
  executableDir,
  NodePath.basename(executableDir) === "MacOS" ? "../Resources" : "resources",
);
// Windows packages keep the server in its own archive.
const serverEntry = NodePath.join(
  resourcesDir,
  NodeFS.existsSync(NodePath.join(resourcesDir, "server.asar")) ? "server.asar" : "app.asar",
  "apps/server/dist/bin.mjs",
);

const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-policy-recovery-"));
const t3Home = NodePath.join(home, "t3");
const workspace = NodePath.join(home, "workspace");
for (const directory of [NodePath.join(t3Home, "userdata"), workspace, artifactsDir])
  NodeFS.mkdirSync(directory, { recursive: true });
NodeFS.writeFileSync(NodePath.join(workspace, "README.md"), "Policy recovery fixture.\n");
const providerInstanceId = ProviderInstanceId.make("federation_fixture_work");
NodeFS.writeFileSync(
  NodePath.join(t3Home, "userdata/settings.json"),
  JSON.stringify({
    providerInstances: {
      [providerInstanceId]: {
        driver: "federationFixture",
        displayName: "Fixture work",
        enabled: true,
        config: { endpoint: "fixture://conformance", model: "saved-model", note: "" },
      },
    },
    // The fixture has no session to resume, so a restart must leave its turns ended.
    continueThreadsAfterServerUpdate: false,
  }),
);
const isolatedEnv = {
  ...process.env,
  HOME: home,
  CFFIXED_USER_HOME: home,
  XDG_CONFIG_HOME: NodePath.join(home, ".config"),
  XDG_DATA_HOME: NodePath.join(home, ".local/share"),
  T3CODE_HOME: t3Home,
  T3CODE_TELEMETRY_ENABLED: "false",
  T3CODE_DISABLE_AUTO_UPDATE: "true",
  T3CODE_PROVIDER_PLUGINS: undefined,
};

const projectId = ProjectId.make("policy-recovery");
const threads = {
  stop: ThreadId.make("policy-recovery-stop"),
  decline: ThreadId.make("policy-recovery-decline"),
  restore: ThreadId.make("policy-recovery-restore"),
};

let step = "preparing the isolated home";
const enter = (next: string) => {
  step = next;
  console.log(`- ${next}`);
};

const waitFor = async <A>(read: () => Promise<A | undefined>): Promise<A> => {
  const deadline = AbortSignal.timeout(STEP_TIMEOUT_MS);
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (deadline.aborted) throw new Error(`Timed out while ${step}.`);
    await NodeTimersPromises.setTimeout(200);
  }
};

const runPackagedCli = async (...args: ReadonlyArray<string>) => {
  const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
    executable,
    [serverEntry, ...args, "--base-dir", t3Home],
    {
      cwd: home,
      timeout: STEP_TIMEOUT_MS,
      env: { ...isolatedEnv, ELECTRON_RUN_AS_NODE: "1" },
    },
  );
  return stdout.trim();
};

// Packaged builds disable Electron's Node inspector, so Playwright attaches over DevTools.
const devToolsEndpoint = (child: NodeChildProcess.ChildProcess) =>
  new Promise<string>((resolve, reject) => {
    let output = "";
    const settle = (finish: () => void) => {
      clearTimeout(timer);
      child.stderr?.off("data", onData);
      child.off("exit", onExit);
      child.off("error", onError);
      finish();
    };
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      const endpoint = /DevTools listening on (ws:\/\/\S+)/.exec(output)?.[1];
      if (endpoint) settle(() => resolve(endpoint));
    };
    const onExit = () => settle(() => reject(new Error("The app exited before DevTools opened.")));
    const onError = (cause: Error) => settle(() => reject(cause));
    const timer = setTimeout(
      () => settle(() => reject(new Error("DevTools did not open in time."))),
      STEP_TIMEOUT_MS,
    );
    child.stderr?.on("data", onData);
    child.once("exit", onExit);
    child.once("error", onError);
  });

interface Runtime {
  readonly pid: number;
  readonly startedAt: string;
  readonly origin: string;
}
interface Launch {
  readonly page: Page;
  readonly client: PolicyRecoveryClient;
}

const launches: Array<{ phase: string; desktopPid: number; runtime: Runtime }> = [];
let child: NodeChildProcess.ChildProcess | undefined;
let browser: Browser | undefined;
let client: PolicyRecoveryClient | undefined;
let page: Page | undefined;

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw cause;
  }
};

const launch = async (
  phase: string,
  /** Omitted to use the installed plugins, which this selection would hide. */
  releases?: ReadonlyArray<FeaturePluginRelease>,
): Promise<Launch> => {
  const previous = launches.at(-1);
  if (previous) {
    enter("waiting for the previous backend to exit");
    await waitFor(async () => (isRunning(previous.runtime.pid) ? undefined : true));
  }
  enter(`launching with plugins ${phase}`);
  const running = NodeChildProcess.spawn(
    executable,
    // Linux CI runners do not allow the Chromium sandbox's user namespaces.
    ["--no-sandbox", "--use-mock-keychain", "--remote-debugging-port=0"],
    {
      stdio: ["ignore", "inherit", "pipe"],
      env: {
        ...isolatedEnv,
        ELECTRON_RUN_AS_NODE: undefined,
        T3CODE_FEATURE_PLUGINS:
          releases &&
          JSON.stringify({
            format: 1,
            plugins: releases.map((release) => ({ enabled: true, release })),
          }),
      },
    },
  );
  child = running;
  running.stderr?.pipe(process.stderr, { end: false });
  browser = await chromium.connectOverCDP(await devToolsEndpoint(running), {
    timeout: STEP_TIMEOUT_MS,
  });
  const context = browser.contexts()[0];
  NodeAssert.ok(context, "The app exposes its browser context.");
  page = context.pages()[0] ?? (await context.waitForEvent("page", { timeout: STEP_TIMEOUT_MS }));
  page.setDefaultTimeout(STEP_TIMEOUT_MS);
  // A killed backend leaves its record behind, so only a new process identity counts.
  const runtime = await waitFor(async () => {
    const file = NodePath.join(t3Home, "userdata/server-runtime.json");
    if (!NodeFS.existsSync(file)) return undefined;
    const record = JSON.parse(NodeFS.readFileSync(file, "utf8")) as Runtime;
    const seen = launches.some(({ runtime }) => runtime.startedAt === record.startedAt);
    return seen ? undefined : record;
  });
  const desktopPid = running.pid;
  NodeAssert.ok(desktopPid, "The desktop process started.");
  for (const earlier of launches) {
    NodeAssert.notEqual(earlier.desktopPid, desktopPid, "Each launch has a new desktop process.");
    NodeAssert.notEqual(earlier.runtime.pid, runtime.pid, "Each launch has a new backend.");
  }
  launches.push({ phase, desktopPid, runtime });
  const token = await runPackagedCli(
    "auth",
    "session",
    "issue",
    "--token-only",
    "--ttl",
    "15 minutes",
  );
  client = await connectPolicyRecoveryClient(runtime.origin, token);
  return { page, client };
};

const closeApp = async () => {
  await client?.close().catch(() => {});
  client = undefined;
  await browser?.close().catch(() => {});
  browser = undefined;
  page = undefined;
  const running = child;
  child = undefined;
  if (running?.pid === undefined || running.exitCode !== null || running.signalCode !== null)
    return;
  const exited = new Promise((resolve) => running.once("exit", resolve));
  running.kill("SIGTERM");
  await Promise.race([exited, NodeTimersPromises.setTimeout(15_000, undefined, { ref: false })]);
  if (running.exitCode === null && running.signalCode === null) {
    running.kill("SIGKILL");
    await exited;
  }
};

const observe = async (
  current: PolicyRecoveryClient,
  childThreadId: ThreadId,
): Promise<PolicyRecoveryObservation> => {
  const read = async (threadId: ThreadId) => {
    const [projection, approvals, policy] = await Promise.all([
      current.projection(threadId),
      current.approvals(projectId, threadId),
      current.policy(projectId, threadId),
    ]);
    return { projection, approvals, policy };
  };
  const [stop, decline, restore, owned] = await Promise.all([
    read(threads.stop),
    read(threads.decline),
    read(threads.restore),
    current.projection(childThreadId),
  ]);
  const restoredId = restore.projection.subagents[0]?.childThreadId;
  return {
    stop,
    decline,
    restore,
    child: owned,
    restoredChild: restoredId ? await current.projection(restoredId) : undefined,
  };
};

const verify = async (
  stage: PolicyRecoveryStage,
  current: PolicyRecoveryClient,
  baseline: PolicyRecoveryBaseline,
) => {
  enter(`checking the ${stage} state`);
  const observation = await observe(current, baseline.childThreadId);
  // Saved before the check, so a failure leaves the state that caused it.
  NodeFS.writeFileSync(
    NodePath.join(artifactsDir, `${stage}.json`),
    JSON.stringify({ stage, baseline, observation }, null, 2),
  );
  checkPolicyRecovery(stage, baseline, observation);
};

const ui = ({ page, client }: Launch) => {
  const editor = page.getByTestId("composer-editor");
  const card = (label: string, summary: string = policyRecoverySummary) =>
    page.getByRole("region", { name: label, exact: true }).filter({ hasText: summary });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  return {
    card,
    editor,
    button,
    open: async (threadId: ThreadId) => {
      await page.goto(`t3code://app/#/${client.environmentId}/${threadId}`);
      // The composer stays mounted between threads, so wait for this thread's own.
      await page
        .locator(`[data-chat-thread-key="${client.environmentId}:${threadId}"]`)
        .getByTestId("composer-editor")
        .waitFor();
    },
    send: async (text: string, action: "Submit message" | "Steer message") => {
      await editor.fill(text);
      await button(action).click();
    },
    queue: async (text: string) => {
      await editor.fill(text);
      await page.keyboard.down("ControlOrMeta");
      try {
        await button("Queue message").click();
      } finally {
        await page.keyboard.up("ControlOrMeta");
      }
    },
    /** Reopens the thread, so the card comes from saved state and not the response just sent. */
    captureSettled: async (label: string, name: string) => {
      await page.reload();
      await editor.waitFor({ state: "visible" });
      await page.locator(".messages-timeline-scroll").press("Home");
      await card(label).scrollIntoViewIfNeeded();
      await page.screenshot({ path: NodePath.join(artifactsDir, `${name}.png`) });
    },
    capture: (name: string) =>
      page.screenshot({ path: NodePath.join(artifactsDir, `${name}.png`) }),
  };
};

const waitForThread = <A>(
  current: PolicyRecoveryClient,
  threadId: ThreadId,
  select: (projection: OrchestrationV2ThreadProjection) => A | undefined,
) => waitFor(async () => select(await current.projection(threadId)));

const held = (projection: OrchestrationV2ThreadProjection) =>
  projection.runs.find(
    (run) =>
      run.status === "running" &&
      providerStarts(projection).some((input) => input.runId === run.id),
  );

const createWork = async (app: Launch): Promise<PolicyRecoveryBaseline> => {
  const { client: current } = app;
  const view = ui(app);
  enter("creating the project and its policy threads");
  await Effect.runPromise(
    current.rpc[WS_METHODS.projectsMutate]({
      type: "project.create",
      commandId: CommandId.make("policy-recovery:project"),
      projectId,
      title: "Policy recovery",
      workspaceRoot: workspace,
    }),
  );
  for (const [name, threadId] of Object.entries(threads)) {
    await Effect.runPromise(
      current.rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId,
        createdBy: "user",
        creationSource: "web",
        title: `Policy recovery ${name}`,
        titleRenamed: true,
        modelSelection: { instanceId: providerInstanceId, model: "saved-model" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        policySelection: BUILTIN_CHAT_POLICY_BINDING,
      }),
    );
    await Effect.runPromise(
      current.rpc[ORCHESTRATION_V2_WS_METHODS.rebindThreadPolicy]({
        scope: current.scopeOf(projectId, threadId),
        commandId: CommandId.make(`${threadId}:bind`),
        expectedBindingRevision: 1,
        selection: policyRecoverySelection,
      }),
    );
  }

  enter("showing settled approvals in the transcript");
  const { page } = app;
  await page.goto("t3code://app/#/settings/chat");
  const visibility = page.getByRole("combobox", { name: "Tool calls in chat", exact: true });
  await visibility.click();
  await page.getByRole("option", { name: "Show all", exact: true }).click();
  await visibility.filter({ hasText: "Show all" }).waitFor();

  enter("starting held parent and child work");
  await view.open(threads.stop);
  await view.send(policyRecoveryPrompts.delegate, "Submit message");
  const parentRun = await waitForThread(current, threads.stop, held);
  const { taskId, childThreadId } = await waitForThread(current, threads.stop, (projection) => {
    const task = projection.subagents[0];
    return task?.childThreadId ? { taskId: task.id, childThreadId: task.childThreadId } : undefined;
  });
  const initial = await waitForThread(current, childThreadId, held);
  enter("queueing an owned follow-up");
  await view.send(policyRecoveryPrompts.enqueue, "Steer message");
  const queuedWith = (text: string) =>
    waitForThread(current, childThreadId, (projection) => {
      const message = projection.messages.find((item) => item.text === text);
      return projection.runs.find(
        (run) => run.status === "queued" && run.userMessageId === message?.id,
      );
    });
  const queued = await queuedWith(policyRecoveryFollowUp);
  enter("queueing an unrelated request in the owned child");
  await view.open(childThreadId);
  await view.queue(unrelatedPrompt);
  const unrelated = await queuedWith(unrelatedPrompt);

  const propose = async (threadId: ThreadId) => {
    enter(`proposing work in ${threadId}`);
    await view.open(threadId);
    // An active turn takes a steer, so only a queued send can wait for approval there.
    await (threadId === threads.stop
      ? view.queue(policyRecoveryPrompts.propose)
      : view.send(policyRecoveryPrompts.propose, "Submit message"));
    await view.card("Approval requested").waitFor();
    const [proposal] = await current.approvals(projectId, threadId);
    NodeAssert.ok(proposal, "The proposal is stored.");
    return proposal;
  };
  const proposals = {
    stop: await propose(threads.stop),
    decline: await propose(threads.decline),
    restore: await propose(threads.restore),
  };
  await view.capture("available");
  return {
    childThreadId,
    taskId,
    runs: {
      parent: runIdentity(parentRun),
      initial: runIdentity(initial),
      queued: runIdentity(queued),
      unrelated: runIdentity(unrelated),
    },
    proposals,
  };
};

const answerWithoutCode = async (app: Launch, baseline: PolicyRecoveryBaseline) => {
  const { client: current } = app;
  const view = ui(app);
  const status = async (threadId: ThreadId, expected: string) =>
    waitFor(async () => {
      const [approval] = await current.approvals(projectId, threadId);
      return approval?.status === expected ? approval : undefined;
    });
  enter("stopping held work with the composer's Stop button");
  await view.open(threads.stop);
  await view.card("Approval requested").waitFor();
  await view.capture("missing");
  await view.button("Stop generation").click();
  await waitForThread(current, baseline.childThreadId, (projection) =>
    projection.runs.find((run) => run.id === baseline.runs.queued.id && run.status === "cancelled"),
  );
  await status(threads.stop, "cancelled");
  await view.captureSettled("Cancelled", "missing-stopped");

  enter("declining a proposal");
  await view.open(threads.decline);
  await view.card("Approval requested").getByRole("button", { name: "Decline" }).click();
  await status(threads.decline, "declined");
  await view.captureSettled("Declined", "missing-declined");

  enter("attempting an approval that needs the missing code");
  await view.open(threads.restore);
  const pending = view.card("Approval requested");
  await pending.getByRole("button", { name: "Approve" }).click();
  await pending.getByText("The response was not accepted.", { exact: false }).waitFor();
  await view.capture("missing-refused");
};

const approveRestored = async (app: Launch) => {
  const { client: current } = app;
  const view = ui(app);
  enter("approving the original proposal");
  await view.open(threads.restore);
  await view.card("Approval requested").getByRole("button", { name: "Approve" }).click();
  enter("waiting for the child's completion to wake its parent");
  const settledRuns = await waitForThread(current, threads.restore, (projection) =>
    completionNotices(projection).length > 0 &&
    projection.subagents[0]?.completionDelivery?.state === "delivered" &&
    projection.runs.every((run) => run.status === "completed")
      ? projection.runs.length
      : undefined,
  );
  // A duplicate wake would arrive as a further run, so give one time to appear.
  await NodeTimersPromises.setTimeout(3_000);
  NodeAssert.equal(
    (await current.projection(threads.restore)).runs.length,
    settledRuns,
    "No further run follows the delivered completion.",
  );
  await view.captureSettled("Approved", "approved");
};

const converse = async (app: Launch, indexHelper: string) => {
  const view = ui(app);
  const { page, client } = app;
  const index = page.getByTestId("federated-index");
  const insertDraft = view.button(draftButton);
  enter("loading the installed plugins");
  await waitFor(async () => {
    const { featurePlugins } = await Effect.runPromise(client.rpc[WS_METHODS.serverGetConfig]({}));
    return conversationServerPlugins.every((id) =>
      featurePlugins?.some((plugin) => plugin.pluginId === id && plugin.available),
    )
      ? true
      : undefined;
  });
  // The page reads its plugins once, and may have done so before the server had them.
  await view.open(threads.decline);
  await waitFor(async () => {
    await page.reload();
    return Promise.all([index, insertDraft].map((item) => item.waitFor({ timeout: 10_000 }))).then(
      () => true,
      () => undefined,
    );
  });
  return runPluginConversation({
    client: app.client,
    projectId,
    providerInstanceId,
    enter,
    waitForThread: (threadId, select) => waitForThread(app.client, threadId, select),
    settle: () => NodeTimersPromises.setTimeout(3_000),
    breakIndex: () => NodeFS.promises.rm(indexHelper),
    view: {
      open: view.open,
      send: view.send,
      draft: async (text) => {
        if (text !== undefined) await view.editor.fill(text);
        return view.editor.textContent();
      },
      showsDraft: async (expected) => {
        await waitFor(async () =>
          (await view.editor.textContent()) === expected ? true : undefined,
        );
      },
      index: async (expected) => {
        await index.click();
        await page.getByTestId("federated-index-status").filter({ hasText: expected }).waitFor();
      },
      press: (name) => view.button(name).click(),
      answer: (summary, decision) =>
        view.card("Approval requested", summary).getByRole("button", { name: decision }).click(),
      capture: view.capture,
    },
  });
};

/** The same journey in the packaged window, then in Chromium on the web app its server hosts. */
const navigateRequests = async (app: Launch) => {
  const runtime = launches.at(-1)?.runtime;
  NodeAssert.ok(runtime, "The app is running.");
  const otherWorkspace = NodePath.join(home, "other-workspace");
  NodeFS.mkdirSync(otherWorkspace);
  const otherProjectId = ProjectId.make("request-navigation-other");
  await Effect.runPromise(
    app.client.rpc[WS_METHODS.projectsMutate]({
      type: "project.create",
      commandId: CommandId.make("request-navigation:project"),
      projectId: otherProjectId,
      title: "Other requests",
      workspaceRoot: otherWorkspace,
    }),
  );
  const check = (surface: "electron" | "web", target: Page, base: string) =>
    checkRequestNavigation({
      surface,
      page: target,
      base,
      client: app.client,
      projectId,
      otherProjectId,
      providerInstanceId,
      enter,
      waitForThread: (threadId, select) => waitForThread(app.client, threadId, select),
      capture: (name) => target.screenshot({ path: NodePath.join(artifactsDir, `${name}.png`) }),
    });
  await check("electron", app.page, "t3code://app/#");

  enter("pairing Chromium with the packaged server");
  const { pairUrl } = JSON.parse(
    await runPackagedCli("auth", "pairing", "create", "--json", "--base-url", runtime.origin),
  ) as { pairUrl: string };
  const web = await chromium.launch();
  try {
    const target = await web.newPage({ viewport: { width: 1360, height: 900 } });
    target.setDefaultTimeout(STEP_TIMEOUT_MS);
    try {
      await target.goto(pairUrl);
      await target.locator("li[data-thread-item]").first().waitFor();
      await check("web", target, runtime.origin);
    } catch (error) {
      await target
        .screenshot({ path: NodePath.join(artifactsDir, "failure-web.png"), timeout: 10_000 })
        .catch(() => {});
      throw error;
    }
  } finally {
    await web.close();
  }
};

let provider: Awaited<ReturnType<typeof serveFixtureArtifacts>> | undefined;
let routing: Awaited<ReturnType<typeof serveThreadContextArtifacts>> | undefined;
try {
  provider = await serveFixtureArtifacts();
  routing = await serveThreadContextArtifacts(0, "policy-recovery-node");
  enter("registering the provider fixture with the packaged CLI");
  await runPackagedCli("plugins", "add", provider.providerUrl, "--allow-accounts");

  const available = await launch("available", [policyRecoveryRelease(routing.entry)]);
  const baseline = await createWork(available);
  await verify("available", available.client, baseline);
  await closeApp();

  const missing = await launch("missing", [
    policyRecoveryRelease(new URL("missing.json", routing.entry).href),
  ]);
  await verify("missing", missing.client, baseline);
  await answerWithoutCode(missing, baseline);
  await verify("stopped", missing.client, baseline);
  await closeApp();

  const restored = await launch("restored", [policyRecoveryRelease(routing.entry)]);
  await verify("restored", restored.client, baseline);
  await approveRestored(restored);
  await verify("approved", restored.client, baseline);
  await closeApp();
  console.log("Policy recovery check passed across three packaged launches.");

  enter("installing the conversation's plugins");
  const indexHelper = await installConversationPlugins(NodePath.join(t3Home, "userdata"));
  const conversation = await launch("conversation");
  const inputs = await converse(conversation, indexHelper);
  await navigateRequests(conversation);
  await closeApp();
  enter("comparing accepted context with the provider's inputs");
  const accepted = readContextDeliveries(NodePath.join(t3Home, "userdata/statev2.sqlite"), inputs);
  NodeFS.writeFileSync(
    NodePath.join(artifactsDir, "conversation.json"),
    JSON.stringify({ inputs, accepted }, null, 2),
  );
  checkContextDeliveries(inputs, accepted);
  console.log("Plugin conversation check passed in a packaged launch.");
  console.log("Request navigation check passed in the packaged window and in paired Chromium.");
} catch (error) {
  console.error(`Policy recovery check failed while ${step}.`);
  console.error(error);
  await page
    ?.screenshot({ path: NodePath.join(artifactsDir, "failure.png"), timeout: 10_000 })
    .catch(() => {});
  process.exitCode = 1;
} finally {
  await closeApp();
  NodeFS.writeFileSync(
    NodePath.join(artifactsDir, "launches.json"),
    JSON.stringify(launches, null, 2),
  );
  const logs = NodePath.join(t3Home, "userdata/logs");
  if (process.exitCode && NodeFS.existsSync(logs))
    NodeFS.cpSync(logs, NodePath.join(artifactsDir, "logs"), { recursive: true });
  NodeFS.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  await provider?.close();
  await routing?.close();
}
