import { graphemeSegmenter } from "../../../utils/graphemePrefix.ts";

import {
  type McpServerConfig,
  type McpServerProjectOverride,
  type McpServerVariable,
  OrchestratorMcpFailure,
  type ProjectId,
  type SecretDestination,
  type SecretRef,
  SecretRequestError,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller, unavailable } from "../../threadAccess.ts";
import { EnvironmentToolkit } from "./tools.ts";

const MARK = /^\p{M}/u;

// Keep whole grapheme clusters within the code point limit so a flag or joined emoji is never cut.
function cutInstructions(text: string, limit: number) {
  const starts: number[] = [];
  let count = 0;
  for (const { index, segment } of graphemeSegmenter().segment(text)) {
    count += Array.from(segment).length;
    if (count > limit) {
      // Segmenter splits some dependent vowel signs (Myanmar ါ) off their letter; drop the letter too.
      let end = index;
      while (end > 0 && MARK.test(text.slice(end, end + 2))) end = starts.pop() ?? 0;
      return { text: text.slice(0, end), truncated: true };
    }
    starts.push(index);
  }
  return { text, truncated: false };
}

export function preferences(settings: ServerSettings) {
  const {
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    skillsLibraryEnabled,
    backgroundActivity,
    sourceControlWritingStyle,
  } = settings;
  const instructions = cutInstructions(sourceControlWritingStyle.customInstructions, 4000);
  return {
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    skillsLibraryEnabled,
    backgroundActivity: { profile: backgroundActivity.profile },
    sourceControlWritingStyle: {
      ...sourceControlWritingStyle,
      customInstructions: instructions.text,
      truncated: instructions.truncated,
    },
  };
}
type McpServerEntry = McpServerConfig | McpServerProjectOverride;

/** MCP servers as `t3_mcp_servers_read` shows them: a secret only as `{ stored }`. */
function mcpServersView(servers: { readonly [name: string]: McpServerEntry }) {
  const values = (variables: ReadonlyArray<McpServerVariable>) =>
    Object.fromEntries(
      variables.map((variable) => [
        variable.name,
        variable.sensitive ? { stored: variable.value !== "" } : variable.value,
      ]),
    );
  return {
    servers: Object.fromEntries(
      Object.entries(servers).map(([name, { enabled, transport }]) => [
        name,
        transport === undefined
          ? { enabled }
          : transport.type === "stdio"
            ? {
                enabled,
                command: transport.command,
                args: transport.args,
                env: values(transport.env),
              }
            : {
                enabled,
                url: transport.url,
                headers: values(transport.headers),
                ...(transport.oauth === undefined
                  ? {}
                  : {
                      oauth: {
                        clientId: transport.oauth.clientId,
                        ...(transport.oauth.clientSecret === undefined
                          ? {}
                          : {
                              clientSecret: transport.oauth.clientSecret.sensitive
                                ? { stored: transport.oauth.clientSecret.value !== "" }
                                : transport.oauth.clientSecret.value,
                            }),
                      },
                    }),
              },
      ]),
    ),
  };
}

type McpValue =
  | string
  | { readonly secretRef: SecretRef; readonly prefix?: string }
  | { readonly stored: true };
interface McpServerInput {
  readonly enabled?: boolean;
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: { readonly [name: string]: McpValue };
  readonly url?: string;
  readonly headers?: { readonly [name: string]: McpValue };
  readonly oauth?: { readonly clientId: string; readonly clientSecret?: McpValue };
}
const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const mcpServerEntries = Effect.fn("EnvironmentToolkit.mcpServerEntries")(function* (
  server: McpServerInput,
  existing: McpServerEntry | undefined,
  projectId: ProjectId | undefined,
) {
  if ((server.command === undefined) === (server.url === undefined)) {
    return yield* invalid("Give either `command` or `url`.");
  }
  if (server.command !== undefined && server.headers !== undefined) {
    return yield* invalid("`headers` go with `url`.");
  }
  if (server.url !== undefined && (server.args !== undefined || server.env !== undefined)) {
    return yield* invalid("`args` and `env` go with `command`.");
  }
  if (server.command !== undefined && server.oauth !== undefined) {
    return yield* invalid("`oauth` goes with `url`.");
  }
  const entries = Object.entries(
    (server.command === undefined ? server.headers : server.env) ?? {},
  );
  // A retained value belongs to its current transport. Recheck against fresh settings at commit.
  const transport = existing?.transport;
  const sameTransport =
    transport !== undefined && (server.command !== undefined) === (transport.type === "stdio");
  const stored = new Set(
    (!sameTransport ? [] : transport.type === "stdio" ? transport.env : transport.headers).flatMap(
      (variable) => (variable.sensitive && variable.value !== "" ? [variable.name] : []),
    ),
  );
  for (const [name, value] of entries) {
    if (typeof value === "string") continue;
    if ("stored" in value && !stored.has(name)) {
      return yield* invalid(`No secret is stored for ${name}.`);
    }
    if ("secretRef" in value && projectId === undefined) {
      return yield* invalid("A `secretRef` can only be used from the thread that asked for it.");
    }
  }
  const oauthSecret = server.oauth?.clientSecret;
  const storedOAuthSecret =
    transport?.type === "http" &&
    transport.oauth?.clientSecret?.sensitive === true &&
    transport.oauth.clientSecret.value !== "";
  if (oauthSecret !== undefined && typeof oauthSecret !== "string") {
    if ("stored" in oauthSecret && !storedOAuthSecret) {
      return yield* invalid("No OAuth client secret is stored for this server.");
    }
    if ("secretRef" in oauthSecret && projectId === undefined) {
      return yield* invalid("A `secretRef` can only be used from the thread that asked for it.");
    }
  }
  return entries;
});

const mcpServerConfig = Effect.fn("EnvironmentToolkit.mcpServerConfig")(function* (
  server: McpServerInput,
  existing: McpServerEntry | undefined,
  projectId: ProjectId | undefined,
  resolved: ReadonlyMap<SecretRef, string>,
) {
  const entries = yield* mcpServerEntries(server, existing, projectId);
  const oauthSecret = server.oauth?.clientSecret;
  const variables = yield* Effect.forEach(
    entries,
    ([name, value]): Effect.Effect<McpServerVariable, OrchestratorMcpFailure> => {
      if (typeof value === "string") return Effect.succeed({ name, value, sensitive: false });
      if ("stored" in value)
        return Effect.succeed({ name, value: "", sensitive: true, valueRedacted: true });
      const secret = resolved.get(value.secretRef);
      return secret === undefined
        ? Effect.fail(invalid("The approved secret is no longer available."))
        : Effect.succeed({
            name,
            value: (value.prefix ?? "") + secret,
            sensitive: true,
          });
    },
  );
  let clientSecret;
  if (typeof oauthSecret === "string") {
    clientSecret = { value: oauthSecret, sensitive: false };
  } else if (oauthSecret !== undefined) {
    if ("stored" in oauthSecret) {
      clientSecret = { value: "", sensitive: true, valueRedacted: true };
    } else {
      const secret = resolved.get(oauthSecret.secretRef);
      if (secret === undefined) {
        return yield* invalid("The approved secret is no longer available.");
      }
      clientSecret = { value: (oauthSecret.prefix ?? "") + secret, sensitive: true };
    }
  }
  const oauth =
    server.oauth === undefined
      ? {}
      : {
          oauth: {
            clientId: server.oauth.clientId,
            ...(clientSecret === undefined ? {} : { clientSecret }),
          },
        };
  return {
    enabled: server.enabled ?? true,
    transport:
      server.command === undefined
        ? { type: "http" as const, url: server.url!, headers: variables, ...oauth }
        : {
            type: "stdio" as const,
            command: server.command,
            args: server.args ?? [],
            env: variables,
          },
  } satisfies McpServerConfig;
});

/** A project's entry: its own server, or with only `enabled`, a switch on the environment's. */
const projectServerEntry = Effect.fn("EnvironmentToolkit.projectServerEntry")(function* (
  server: McpServerInput,
  existing: McpServerProjectOverride | undefined,
  inherited: McpServerConfig | undefined,
  projectId: ProjectId | undefined,
  resolved: ReadonlyMap<SecretRef, string>,
) {
  if (server.command !== undefined || server.url !== undefined) {
    return yield* mcpServerConfig(server, existing, projectId, resolved);
  }
  if (server.args !== undefined || server.env !== undefined || server.headers !== undefined) {
    return yield* invalid(
      "Give `command` or `url`, or only `enabled` to switch the environment's.",
    );
  }
  if (inherited === undefined) {
    return yield* invalid("The environment has no server by that name to switch.");
  }
  return { enabled: server.enabled ?? true } satisfies McpServerProjectOverride;
});

const requireProject = Effect.fn("EnvironmentToolkit.requireProject")(function* (
  projectId: ProjectId,
) {
  const projects = yield* Project.ProjectService;
  const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
  if (Option.isNone(project)) return yield* invalid("The project was not found.");
});

const GB = 1e9;
const gigabytes = (bytes: number) => Math.round((bytes / GB) * 10) / 10;

const machine = Effect.gen(function* () {
  const hostResources = yield* HostResources.HostResources;
  const [snapshot, pressure] = yield* Effect.all([hostResources.read, hostResources.readPressure], {
    concurrency: "unbounded",
  });
  return {
    pressure: {
      memory: pressure.memory,
      cpu: pressure.cpu,
      io: pressure.io,
      disk: pressure.disk,
    },
    cpuCount: snapshot.cpuCount,
    cpuUsedPercent:
      snapshot.cpuUtilization === null ? null : Math.round(snapshot.cpuUtilization * 100),
    memoryAvailableGb: gigabytes(snapshot.availableMemoryBytes),
    memoryTotalGb: gigabytes(snapshot.totalMemoryBytes),
    diskFreeGb:
      snapshot.diskFreeBytes === undefined || snapshot.diskFreeBytes === null
        ? null
        : gigabytes(snapshot.diskFreeBytes),
  };
});

const access = Effect.gen(function* () {
  const context = yield* readCaller();
  const environment = yield* Environment.ServerEnvironment;
  const descriptor = yield* environment.getDescriptor;
  if (descriptor.environmentId !== context.scope.environmentId)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This credential belongs to another environment.",
    });
  return { ...context, descriptor, settings: yield* Settings.ServerSettingsService };
});
export const layer = McpToolAccess.toLayer(EnvironmentToolkit, {
  t3_environment_read: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const { descriptor, settings } = yield* access;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      return {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        serverVersion: descriptor.serverVersion,
        platform: descriptor.platform,
        preferences: preferences(current),
        machine: yield* machine,
      };
    }),
  ),
  t3_environment_preferences_update: McpToolAccess.writesEnvironment((patch, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = Effect.gen(function* () {
        // The turn may have ended, or the thread's modes changed, while this waited for the lock.
        yield* check;
        const { settings } = yield* access;
        return preferences(
          yield* settings.updateSettings(patch).pipe(Effect.mapError(unavailable)),
        );
      });
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
  t3_mcp_servers_read: McpToolAccess.reads(({ projectId }) =>
    Effect.gen(function* () {
      const { settings } = yield* access;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      if (projectId === undefined) return mcpServersView(current.mcpServers);
      yield* requireProject(projectId);
      return mcpServersView(current.projectSettingsOverrides[projectId]?.mcpServers ?? {});
    }),
  ),
  t3_mcp_server_update: McpToolAccess.writesEnvironment(({ projectId, name, server }, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const secretRequests = yield* SecretRequests.SecretRequests;
      const { caller } = yield* check;
      const { settings } = yield* access;
      const initial = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      if (projectId !== undefined) yield* requireProject(projectId);
      const existing =
        projectId === undefined
          ? initial.mcpServers[name]
          : initial.projectSettingsOverrides[projectId]?.mcpServers?.[name];
      let entries: ReadonlyArray<readonly [string, McpValue]> = [];
      if (server !== null) {
        if (projectId !== undefined && server.command === undefined && server.url === undefined) {
          yield* projectServerEntry(
            server,
            existing,
            initial.mcpServers[name],
            caller?.projectId,
            new Map<SecretRef, string>(),
          );
        } else {
          entries = yield* mcpServerEntries(server, existing, caller?.projectId);
        }
      }
      // The credential's concrete destination: which server entry, and the URL or command
      // that receives it. The approval is bound to this, so the sink writes nowhere else.
      const destination = {
        kind: "mcp-server",
        projectId: projectId ?? null,
        name,
        target:
          server === null
            ? ""
            : server.url !== undefined
              ? server.url
              : [server.command ?? "", ...(server.args ?? [])].join(" "),
      } as const;
      const inputs = [...entries.map(([, value]) => value), server?.oauth?.clientSecret].flatMap(
        (value) =>
          value === undefined || typeof value === "string" || !("secretRef" in value)
            ? []
            : [
                {
                  ref: value.secretRef,
                  projectId: caller!.projectId,
                  caller: scope.thread,
                  destination,
                },
              ],
      );
      // Vault work must not hold the lock Stop needs. Every approval stays monitored
      // through this callback, including while the final write waits for the lock.
      const save = (
        values: ReadonlyArray<string>,
        validate: Effect.Effect<void, SecretRequestError>,
        destinations: ReadonlyArray<SecretDestination>,
      ) => {
        // Every ref in one call names the same server; a mixed call is refused above.
        // With no ref there is no value to redirect, so the write needs no binding.
        const bound = destinations[0] ?? destination;
        if (bound.kind !== "mcp-server" || bound.name !== name)
          return Effect.fail(new SecretRequestError({ reason: "ref_unavailable" }));
        const resolved = new Map<SecretRef, string>(
          inputs.map((input, index) => [input.ref, values[index]!]),
        );
        const update = Effect.gen(function* () {
          const { caller: currentCaller } = yield* check;
          const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
          if (projectId !== undefined) {
            yield* requireProject(projectId);
            const entry =
              server === null
                ? null
                : yield* projectServerEntry(
                    server,
                    current.projectSettingsOverrides[projectId]?.mcpServers?.[bound.name],
                    current.mcpServers[bound.name],
                    currentCaller?.projectId,
                    resolved,
                  );
            yield* validate;
            const saved = yield* settings
              .updateProjectMcpServer(projectId, bound.name, entry)
              .pipe(Effect.mapError(unavailable));
            return mcpServersView(saved.projectSettingsOverrides[projectId]?.mcpServers ?? {});
          }
          const config =
            server === null
              ? null
              : yield* mcpServerConfig(
                  server,
                  current.mcpServers[bound.name],
                  currentCaller?.projectId,
                  resolved,
                );
          yield* validate;
          const saved = yield* (yield* McpSignIn.McpSignIn)
            .saveServer({ threadId: scope.thread?.threadId, name: bound.name, config })
            .pipe(
              Effect.mapError((error) =>
                error._tag === "ProviderMcpSignInError"
                  ? new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: error.detail,
                    })
                  : unavailable(),
              ),
            );
          return mcpServersView(saved.mcpServers);
        });
        return scope.thread === undefined
          ? update
          : executor.withLock(scope.thread.threadId, update);
      };
      return yield* (
        inputs.length === 0
          ? save(
              [],
              Effect.void,
              inputs.map((input) => input.destination),
            )
          : secretRequests.withConsumed(inputs, save)
      ).pipe(
        Effect.mapError((error) =>
          error._tag === "SecretRequestError" ? invalid(error.message) : error,
        ),
      );
    }),
  ),
});
