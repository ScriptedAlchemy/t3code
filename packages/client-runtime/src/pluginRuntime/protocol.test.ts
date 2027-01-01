import { describe, expect, it } from "@rstest/core";

import { decodePluginRuntimeInbound, type PluginRuntimeMount } from "./protocol.ts";

/** A delegated thread's id carries its parent's, percent-encoded again at each level. */
const long = (name: string) => `${name}:${"thread%2525253Adelegated-task%2525253A".repeat(16)}`;
const scope = {
  environmentId: long("env"),
  projectId: long("project"),
  threadId: long("thread"),
};
const release = { pluginId: "a/b", releaseId: "1" };
const admitted = [release];
const feature = {
  owner: scope,
  config: { environment: { environmentId: scope.environmentId }, featurePlugins: [] },
  canRead: true,
  canReadFiles: true,
  canOperate: false,
};
const file = { path: "a.ts", text: "a", initialLine: null };
const composer = {
  draftKey: `${scope.environmentId}:${scope.threadId}`,
  revision: 0,
  text: "",
  attachmentCount: 0,
  canEdit: true,
  canSubmit: true,
  disabledReason: null,
  isRunning: false,
  interactionMode: "default",
  planModeAvailable: false,
  modelSelection: null,
  availableModels: [],
} as const;

const mounts: ReadonlyArray<PluginRuntimeMount> = [
  { surface: "navigation.page", contributionId: "a/b/page", scope, feature },
  {
    surface: "view",
    view: "thread.linked-items",
    scope,
    data: { items: [{ id: scope.threadId, title: "Child", kind: "thread" }] },
    admitted,
    feature,
  },
  {
    surface: "view",
    view: "thread.details",
    scope,
    data: { projectName: null, workingDirectory: null },
    admitted,
  },
  {
    surface: "view",
    view: "file.preview.actions",
    scope,
    data: { ...file, workspaceRevision: null },
    selection: { contributionId: "a/b/file", ...release },
  },
  {
    surface: "file.preview",
    view: "file.preview",
    scope,
    data: file,
    views: [{ contributionId: "a/b/file", ...release }],
    canQuote: false,
  },
  {
    surface: "settings.page",
    contributionId: "a/b/settings",
    scope: { environmentId: scope.environmentId, projectId: scope.projectId },
    fields: [],
    values: {},
    writable: true,
  },
  { surface: "search.source", scope, admitted, feature },
  { surface: "composer.context", scope, admitted, feature, request: { kind: "actions" } },
  { surface: "command", contributionId: "a/b/run", scope, composer, thread: null, admitted },
  {
    surface: "composer.intent",
    scope,
    composer,
    submissionTarget: "provider-turn",
    prepare: true,
    admitted,
  },
  {
    surface: "sidebar.collection",
    environmentId: scope.environmentId,
    admitted,
    input: {
      channel: "list",
      revision: 0,
      threads: [
        {
          ...scope,
          key: `${scope.environmentId}:${scope.threadId}`,
          title: "Child",
          parentThreadId: long("parent"),
          policy: null,
        },
      ],
      protectedKeys: [`${scope.environmentId}:${scope.threadId}`],
      hasUnloadedSettledThreads: false,
    },
  },
  {
    surface: "rows",
    view: "timeline.message",
    environmentId: scope.environmentId,
    admitted,
    layout: {
      revision: 0,
      rows: [
        {
          id: long("message"),
          rect: { x: 0, y: 0, width: 1, height: 1 },
          originalHeight: 1,
          scope: { projectId: scope.projectId, threadId: scope.threadId },
          data: { messageId: long("message"), role: "user", text: "", streaming: false },
        },
      ],
    },
  },
];

describe("plugin runtime mounts", () => {
  it.each(mounts.map((mount) => ["view" in mount ? mount.view : mount.surface, mount] as const))(
    "%s opens in a delegated thread, whose ids pass 256 characters",
    (_name, mount) => {
      const message = { _tag: "mount", mount, theme: "light", locale: "en" };
      expect(decodePluginRuntimeInbound(JSON.stringify(message))).toEqual(message);
    },
  );
});
