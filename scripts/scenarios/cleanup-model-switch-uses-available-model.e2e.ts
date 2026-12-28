import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const claude = ProviderInstanceId.make("claudeAgent");

/** Answers only the status probe, as a signed-in Claude Code: no account or model is used. */
const CLAUDE_STATUS_SOURCE = `
import * as readline from "node:readline";
if (process.argv.includes("--version")) {
  console.log("2.1.300 (Claude Code)");
  process.exit(0);
}
const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type !== "control_request") return;
  const reply = (response) =>
    console.log(
      JSON.stringify({
        type: "control_response",
        response: { request_id: message.request_id, ...response },
      }),
    );
  if (message.request?.subtype === "initialize") {
    reply({
      subtype: "success",
      response: { commands: [], agents: [], models: [], account: { tokenSource: "scenario" } },
    });
  } else {
    reply({ subtype: "error", error: "The scenario's Claude only reports its status." });
  }
});
lines.on("close", () => process.exit(0));
`;

/**
 * A machine with Claude and no Codex. Codex stays enabled, as by default: once it is turned off,
 * the server itself replaces the default text model.
 */
const useClaudeWithoutCodex = (home: string, origin: string) =>
  runPromise(
    Effect.gen(function* () {
      const client = yield* rpcClient(home, origin);
      const binaryPath = writeFakeCli({
        directory: `${home}/claude-cli`,
        name: "claude",
        source: CLAUDE_STATUS_SOURCE,
      });
      yield* client["server.updateSettings"]({
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId: claude,
          instance: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            config: { binaryPath, homePath: `${home}/claude-config` },
          },
        },
      });
      yield* client["server.updateSettings"]({
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId: ProviderInstanceId.make("codex"),
          instance: {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            config: { setupMode: "existing", binaryPath: "codex-is-not-installed" },
          },
        },
      });
      // The switch only offers providers whose check has finished.
      yield* client.subscribeServerConfig({}).pipe(
        Stream.filter((event) => {
          const providers =
            event.type === "snapshot"
              ? event.config.providers
              : event.type === "providerStatuses"
                ? event.payload.providers
                : [];
          return providers.some(
            (provider) => provider.instanceId === claude && provider.status === "ready",
          );
        }),
        Stream.runHead,
      );
    }).pipe(Effect.scoped, Effect.timeout("30 seconds")),
  );

/** The provider saved for a setting, once that server lists the saved model as available. */
const savedProvider = (
  home: string,
  origin: string,
  key: "speechPostProcessingModelSelection" | "sourceControlWriterModelSelection",
) =>
  runPromise(
    Effect.gen(function* () {
      const client = yield* rpcClient(home, origin);
      const { providers, settings } = yield* client["server.getConfig"]({});
      const selection = settings[key];
      const provider = providers.find(({ instanceId }) => instanceId === selection?.instanceId);
      return provider?.status === "ready" &&
        provider.models.some(({ slug }) => slug === selection?.model)
        ? provider.instanceId
        : null;
    }).pipe(Effect.scoped),
  );

const cleanupProvider = (home: string, origin: string) =>
  savedProvider(home, origin, "speechPostProcessingModelSelection");

test(
  "The cleanup model switch saves a model the environments have",
  WEB,
  async ({ t3, app, screen }) => {
    await t3.project("demo");
    const origin = app.baseUrl ?? "";
    const server = startSecondServer(origin);
    try {
      const { host, token } = await server.ready;
      await useClaudeWithoutCodex(T3_HOME, origin);
      await useClaudeWithoutCodex(SECOND_HOME, host);

      const cleanupSwitch = screen.getByRole("switch", "Use a separate cleanup model");
      const openCleanup = async () => {
        await t3.open("/settings/voice");
        await screen.getByRole("switch", "Clean up transcripts").waitFor();
        if (!(await cleanupSwitch.isVisible())) {
          await screen.getByRole("button", "Advanced", { exact: true }).tap();
        }
        await expect(cleanupSwitch).toBeEnabled();
      };

      const cleanup = screen.getByRole("switch", "Clean up transcripts");
      await t3.open("/settings/voice");
      await cleanup.waitFor({ timeout: 60_000 });
      await cleanup.tap();
      await expect(cleanup).toBeChecked();
      await openCleanup();
      await cleanupSwitch.tap();
      await expect(cleanupSwitch).toBeChecked();
      await app.screenshot("one-environment");
      await expect.soft(await cleanupProvider(T3_HOME, origin)).toBe(claude);
      await cleanupSwitch.tap();
      await expect(cleanupSwitch).not.toBeChecked();

      await t3.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog", "Add Environment", { exact: true });
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment", { exact: true }).tap();
      await dialog.waitFor({ state: "hidden" });

      await openCleanup();
      await cleanupSwitch.tap();
      await app.screenshot("two-environments");
      await expect(cleanupSwitch).toBeChecked();
      expect(await cleanupProvider(T3_HOME, origin)).toBe(claude);
      expect(await cleanupProvider(SECOND_HOME, host)).toBe(claude);

      const writerSwitch = screen.getByRole("switch", "Use a separate source control writer model");
      await t3.open("/settings/source-control");
      const advanced = screen.getByRole("button", "Advanced", { exact: true });
      await advanced.waitFor();
      if (!(await writerSwitch.isVisible())) await advanced.tap();
      await expect(writerSwitch).toBeEnabled();
      await writerSwitch.tap();
      await app.screenshot("writer-two-environments");
      await expect(writerSwitch).toBeChecked();
      for (const [home, address] of [
        [T3_HOME, origin],
        [SECOND_HOME, host],
      ] as const) {
        expect(await savedProvider(home, address, "sourceControlWriterModelSelection")).toBe(
          claude,
        );
      }
    } finally {
      await server.stop();
    }
  },
);
