import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import type { ThreadToolOverrides } from "@t3tools/contracts/agentTools";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Base64Url from "effect/encoding/Base64Url";

import { mergeProjectDisabledSkills } from "./projectSettings.ts";

// A path separator is "__". The single "_" before a local ID is always followed by a
// letter. Escape punctuation inside path components so nested plugins cannot claim a parent's tool.
const featureToolPrefix = (pluginId: string) =>
  `t3_p_${pluginId.replaceAll("_", "_1").replaceAll(".", "_0").replaceAll("/", "__")}_`;

/** Stable across releases. Preserve ordinary local IDs, including suffixes used for discovery. */
export function featureToolName(pluginId: string, localId: string): string {
  const name =
    featureToolPrefix(pluginId) + localId.replace(/_(?=[01])/g, "_1").replaceAll(".", "_0");
  if (`mcp__t3-code__${name}`.length <= 64) return name;

  // A publisher starts with a letter. Reserve 0 for a compact namespace with room for all
  // 32 local ID characters. An unused character stands for dots without expanding the ID.
  const hash = Base64Url.encode(sha256(utf8ToBytes(pluginId))).slice(0, 11);
  const dot = localId.includes(".")
    ? [..."0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"].find((char) => !localId.includes(char))!
    : "_";
  return `t3_p_0${hash}${dot}${localId.replaceAll(".", dot)}`;
}

/** For showing and revoking saved approvals only. Legacy names never enter the tool catalog. */
export function approvedFeatureToolId(pluginId: string, tool: string): string | undefined {
  const prefix = featureToolPrefix(pluginId);
  const compact = /^t3_p_0[\w-]{11}([0-9A-Z_])([\w-]{1,32})$/.exec(tool);
  let localId: string;
  if (tool.startsWith(prefix)) {
    localId = tool
      .slice(prefix.length)
      .replace(/_([01])/g, (_, code) => (code === "0" ? "." : "_"));
  } else if (compact) {
    const [, dot, id] = compact;
    localId = dot === "_" ? id! : id!.replaceAll(dot!, ".");
  } else {
    const legacy = /^t3_plugin_([0-9a-f]{16})_([a-zA-Z][a-zA-Z0-9._-]{0,31})$/.exec(tool);
    if (!legacy) return undefined;
    const [, hash, id] = legacy;
    const digest = bytesToHex(sha256(utf8ToBytes(JSON.stringify([pluginId, id]))));
    return digest.startsWith(hash!) ? id : undefined;
  }
  return /^[a-zA-Z][a-zA-Z0-9._-]{0,31}$/.test(localId) &&
    featureToolName(pluginId, localId) === tool
    ? localId
    : undefined;
}

type EffectiveTools = Pick<ServerSettings, "disabledSkills" | "mcpServers">;

export function isSkillDisabled(disabledSkills: ReadonlyArray<string>, name: string): boolean {
  const lowered = name.toLowerCase();
  return disabledSkills.some((entry) => entry.toLowerCase() === lowered);
}

/** Whether T3 itself gives agents a server named `name`, on the environment or in any project. */
export function isT3McpServer(
  settings: Pick<ServerSettings, "mcpServers" | "projectSettingsOverrides">,
  name: string,
): boolean {
  return (
    Object.hasOwn(settings.mcpServers, name) ||
    Object.values(settings.projectSettingsOverrides).some(
      (project) => project?.mcpServers?.[name]?.transport !== undefined,
    )
  );
}

/**
 * Whether T3's agent sessions skip the agent's own server `name`. A server T3 gives agents has its
 * own switch in `mcpServers`, so the list never reaches it.
 */
export function isAgentMcpServerOff(
  settings: Pick<
    ServerSettings,
    "disabledAgentMcpServers" | "mcpServers" | "projectSettingsOverrides"
  >,
  name: string,
): boolean {
  return settings.disabledAgentMcpServers.includes(name) && !isT3McpServer(settings, name);
}

/** Whether a command server starts with every session. A project's own server has its own choice. */
export function mcpServerStartsEagerly(
  settings: Pick<ServerSettings, "eagerMcpServers" | "projectSettingsOverrides">,
  projectId: ProjectId | null | undefined,
  name: string,
): boolean {
  const own =
    projectId == null
      ? undefined
      : settings.projectSettingsOverrides[projectId]?.mcpServers?.[name];
  return (own?.transport && own.eager) ?? settings.eagerMcpServers.includes(name);
}

function switchesEqual(
  left: Readonly<Record<string, boolean>> | undefined,
  right: Readonly<Record<string, boolean>> | undefined,
): boolean {
  const entries = Object.entries(left ?? {});
  const other = right ?? {};
  return (
    entries.length === Object.keys(other).length &&
    entries.every(([name, on]) => Object.hasOwn(other, name) && other[name] === on)
  );
}

/** Equal overrides whatever their key order; absent and empty read alike. */
export function threadToolOverridesEqual(
  left: ThreadToolOverrides | undefined,
  right: ThreadToolOverrides | undefined,
): boolean {
  return (
    switchesEqual(left?.mcpServers, right?.mcpServers) && switchesEqual(left?.skills, right?.skills)
  );
}

/**
 * Settings' tools with a thread's overrides applied: the thread wins. A server
 * the settings don't define is skipped; skill names match ignoring case.
 */
export function applyThreadToolOverrides<Tools extends EffectiveTools>(
  effective: Tools,
  overrides: ThreadToolOverrides | undefined,
): Tools {
  const servers = overrides?.mcpServers ?? {};
  const skills = overrides?.skills ?? {};
  if (Object.keys(servers).length === 0 && Object.keys(skills).length === 0) return effective;
  const mcpServers = Object.fromEntries(
    Object.entries(effective.mcpServers).map(([name, server]) => [
      name,
      Object.hasOwn(servers, name) ? { ...server, enabled: servers[name]! } : server,
    ]),
  ) as Tools["mcpServers"];
  const disabledSkills = mergeProjectDisabledSkills(
    effective.disabledSkills,
    Object.fromEntries(Object.entries(skills).map(([name, on]) => [name, !on])),
  );
  return { ...effective, mcpServers, disabledSkills };
}
