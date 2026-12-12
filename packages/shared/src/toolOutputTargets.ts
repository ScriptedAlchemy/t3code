import * as Predicate from "effect/Predicate";

/** Resolved tool destinations; the canonical item supplies environment, thread, and project. */
export type ToolActivityTarget =
  | { readonly kind: "preview"; readonly tabId: string }
  | {
      readonly kind: "device";
      readonly hostId: string;
      readonly deviceId: string;
      readonly platform: "ios" | "android";
      readonly name: string;
    }
  | {
      readonly kind: "pull-request";
      readonly host: string;
      readonly repository: string;
      readonly number: number;
      readonly url: string;
    };

export interface ToolActivityRequestScope {
  readonly environmentId?: string;
  readonly threadId?: string;
}

const MAX_TARGETS = 16;
const PREVIEW_TOOLS = new Set([
  "preview_status",
  "preview_open",
  "preview_navigate",
  "preview_dialog",
  "preview_snapshot",
  "preview_act",
  "preview_click",
  "preview_press",
  "preview_type",
  "preview_hover",
  "preview_select",
  "preview_drag",
  "preview_upload",
  "preview_scroll",
  "preview_resize",
  "preview_evaluate",
  "preview_wait_for",
  "preview_set_appearance",
  "preview_recording_start",
  "preview_recording_stop",
]);
const PREVIEW_TAB_RESULTS = new Set([
  "preview_status",
  "preview_open",
  "preview_navigate",
  "preview_dialog",
  "preview_resize",
  "preview_set_appearance",
  "preview_recording_start",
]);
const PULL_REQUEST_TOOLS = new Set([
  "link_pull_request",
  "list_thread_pull_requests",
  "watch_pull_request",
  "unwatch_pull_request",
  "write_pull_request_guides",
  "read_pull_request_guide",
  "pull_request_read",
  "pull_request_create",
  "pull_request_update",
  "pull_request_respond",
  "pull_request_review",
  "pull_request_merge",
  "ci_logs",
  "ci_rerun",
]);

function boundedText(value: unknown, max = 256): string | undefined {
  return typeof value === "string" &&
    value.length <= max &&
    value.trim() !== "" &&
    !/[\u0000-\u001f\u007f]/.test(value)
    ? value
    : undefined;
}

/** An empty decoded request proves default scope; omitted or summarized input proves nothing. */
export function readToolActivityRequestScope(input: unknown): ToolActivityRequestScope | undefined {
  let value = input;
  if (typeof value === "string") {
    if (value.length > 16_384 || new TextEncoder().encode(value).byteLength > 16_384)
      return undefined;
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (
    !Predicate.isObject(value) ||
    Array.isArray(value) ||
    (value.truncated === true && typeof value.summary === "string")
  )
    return undefined;
  const environmentId = boundedText(value.environmentId);
  const threadId = boundedText(value.threadId);
  if (
    (value.environmentId !== undefined && environmentId === undefined) ||
    (value.threadId !== undefined && threadId === undefined)
  )
    return undefined;
  return {
    ...(environmentId === undefined ? {} : { environmentId }),
    ...(threadId === undefined ? {} : { threadId }),
  };
}

function pageUrl(value: unknown): string | undefined {
  const text = boundedText(value, 4096);
  if (text === undefined) return undefined;
  try {
    const url = new URL(text);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

function readTarget(
  kind: ToolActivityTarget["kind"],
  data: Record<PropertyKey, unknown>,
): ToolActivityTarget | undefined {
  switch (kind) {
    case "preview": {
      const tabId = boundedText(data.tabId);
      return tabId === undefined ? undefined : { kind, tabId };
    }
    case "device": {
      const hostId = boundedText(data.hostId);
      const deviceId = boundedText(data.deviceId);
      const name = boundedText(data.name);
      const platform = data.platform;
      return hostId === undefined ||
        deviceId === undefined ||
        name === undefined ||
        (platform !== "ios" && platform !== "android")
        ? undefined
        : { kind, hostId, deviceId, platform, name };
    }
    case "pull-request": {
      const host = boundedText(data.host);
      const repository = boundedText(data.repository, 1024);
      const number = data.number;
      const url = pageUrl(data.url);
      return host === undefined ||
        repository === undefined ||
        url === undefined ||
        typeof number !== "number" ||
        !Number.isSafeInteger(number) ||
        number <= 0
        ? undefined
        : { kind, host, repository, number, url };
    }
  }
}

/** Exact tool adapters, never inference from arbitrary output, requested aliases, or page script values. */
export function readToolActivityTargets(
  tool: string | null,
  data: Record<PropertyKey, unknown>,
): ToolActivityTarget[] {
  if (tool === null) return [];
  const kind = PREVIEW_TOOLS.has(tool)
    ? "preview"
    : tool === "device_open" || tool === "device_screenshot"
      ? "device"
      : PULL_REQUEST_TOOLS.has(tool)
        ? "pull-request"
        : undefined;
  if (kind === undefined) return [];

  let candidates: ReadonlyArray<unknown>;
  if (data.activityTargets !== undefined) {
    if (!Array.isArray(data.activityTargets) || data.activityTargets.length > MAX_TARGETS)
      return [];
    candidates = data.activityTargets.filter(
      (entry) => Predicate.isObject(entry) && entry.kind === kind,
    );
  } else if (kind === "preview") {
    // Evaluated JavaScript can return a field named tabId; only host presentation metadata is valid.
    candidates = PREVIEW_TAB_RESULTS.has(tool) ? [data] : [];
  } else if (kind === "device") {
    candidates = Predicate.isObject(data.device)
      ? [
          {
            hostId: data.device.hostId,
            deviceId: data.device.id,
            platform: data.device.platform,
            name: data.device.name,
          },
        ]
      : [];
  } else if (tool === "list_thread_pull_requests" || tool === "write_pull_request_guides") {
    const entries = tool === "list_thread_pull_requests" ? data.pullRequests : data.guides;
    candidates = Array.isArray(entries)
      ? entries
          .slice(0, MAX_TARGETS)
          .filter(
            (entry) =>
              tool !== "write_pull_request_guides" ||
              (Predicate.isObject(entry) &&
                (entry.outcome === "started" || entry.outcome === "running")),
          )
      : [];
  } else {
    candidates = [data];
  }
  const targets = new Map<string, ToolActivityTarget>();
  for (const entry of candidates) {
    const target = Predicate.isObject(entry) ? readTarget(kind, entry) : undefined;
    if (target !== undefined) targets.set(JSON.stringify(target), target);
  }
  return [...targets.values()];
}
