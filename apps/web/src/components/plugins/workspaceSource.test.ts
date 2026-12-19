import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ProjectReadFileInput,
  type ProjectReadFileResult,
  type ScopedThreadRef,
  type ServerConfig,
} from "@t3tools/contracts";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { WorkspaceSourceLocation } from "@t3tools/plugin-api/ui";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadProjectionFixture } from "~/test-fixtures";
import { createWorkspaceSourceAction, type WorkspaceSourceIo } from "./workspaceSource";

type FileReply = ProjectReadFileResult & {
  sourceIdentity?: { checkoutDigest: string; sha256: string };
};

const projectId = ProjectId.make("project");
const threadId = ThreadId.make("source-owner");
const path = "src/main.ts";
const sha256 = "c".repeat(64);
const entry = { pluginId: "fixture/plugin", releaseId: "fixture-release" };

function checkout(environmentId: EnvironmentId, checkoutDigest: string, contents: string) {
  const projection = makeThreadProjectionFixture();
  const worktreePath = `/fixture/${environmentId}/worktrees/source-owner`;
  const config = {
    environment: { environmentId },
    featurePlugins: [
      {
        ...entry,
        available: true,
        hostApiVersion: featureHostCompatibility.hostApiVersion,
        generation: "g1",
      },
    ],
  } as unknown as ServerConfig;
  const file: FileReply = {
    relativePath: path,
    contents,
    byteLength: new TextEncoder().encode(contents).length,
    truncated: false,
    sourceIdentity: { checkoutDigest, sha256 },
  };
  return {
    environmentId,
    checkoutDigest,
    root: `/fixture/${environmentId}/repo`,
    worktreePath,
    config,
    session: { initialConfig: Effect.succeed(config) } as unknown as NonNullable<
      ReturnType<WorkspaceSourceIo["session"]>
    >,
    projection: {
      ...projection,
      thread: { ...projection.thread, id: threadId, projectId, worktreePath },
    },
    file,
    response: Promise.resolve(file),
  };
}

function setup() {
  const local = checkout(EnvironmentId.make("local"), "a".repeat(64), "local\nsource");
  const remote = checkout(EnvironmentId.make("remote"), "b".repeat(64), "remote\nsource");
  const environments = new Map([local, remote].map((server) => [server.environmentId, server]));
  const readable = new Set(environments.keys());
  const navigation = { current: null as AbortController | null };
  const origin = { active: true, captured: [] as ScopedThreadRef[], restored: false };
  const opened: ScopedThreadRef[] = [];
  const reveals: Parameters<WorkspaceSourceIo["reveal"]>[0][] = [];
  const ownerReads: ScopedThreadRef[] = [];
  const fileReads: { environmentId: EnvironmentId; input: ProjectReadFileInput }[] = [];
  const remoteReadStarted = Promise.withResolvers<void>();
  const findProjection = (target: ScopedThreadRef) => {
    const projection = environments.get(target.environmentId)?.projection;
    return projection?.thread.id === target.threadId ? projection : undefined;
  };
  const io: WorkspaceSourceIo = {
    serverConfig: (id) => environments.get(id)?.config ?? null,
    session: (id) => environments.get(id)?.session ?? null,
    canRead: (id) => readable.has(id),
    workspaceRoot: (ref) =>
      ref.projectId === projectId ? environments.get(ref.environmentId)?.root : undefined,
    ownerThread: (ref) =>
      ref.environmentId === local.environmentId ? findProjection(ref)?.thread : undefined,
    ownerDeleted: (ref) => !findProjection(ref),
    poppedOut: () => false,
    readOwner: (environmentId, threadId) =>
      Effect.sync(() => {
        const ref = scopeThreadRef(environmentId, threadId);
        ownerReads.push(ref);
        const projection = findProjection(ref);
        if (!projection) throw new Error("Unexpected projection request");
        return projection;
      }),
    readFile: (environmentId, input) =>
      Effect.promise(() => {
        fileReads.push({ environmentId, input });
        const server = environments.get(environmentId);
        if (server === remote) remoteReadStarted.resolve();
        if (!server || input.cwd !== server.worktreePath || input.relativePath !== path)
          throw new Error("File not in the requested checkout");
        return server.response;
      }),
    reveal: async (source, navigate) => {
      reveals.push(source);
      await navigate();
      return source.isCurrent()
        ? { status: "completed" }
        : { status: "refused", reason: "unavailable" };
    },
  };
  const target = scopeThreadRef(remote.environmentId, threadId);
  const action = createWorkspaceSourceAction(
    {
      environmentId: remote.environmentId,
      projectId,
      entry,
      hostIsCurrent: () => environments.has(remote.environmentId),
      originIsCurrent: () => origin.active,
      allowed: (ref) => findProjection(ref)?.thread.projectId === projectId,
      navigation: () => navigation,
      parent: scopeThreadRef(remote.environmentId, ThreadId.make("active-thread")),
      view: {} as Window,
      destination: (ref) => {
        origin.captured.push(ref);
        return {
          isCurrent: () => opened.at(-1) === ref,
          reveal: () => {
            opened.push(ref);
          },
          onUnavailable: () => {
            origin.restored = true;
          },
        };
      },
    },
    io,
  );
  const location = {
    kind: "workspace",
    ...target,
    projectId,
    checkoutDigest: remote.checkoutDigest,
    path,
    line: 2,
    sha256,
  } satisfies WorkspaceSourceLocation;

  async function startPendingRead() {
    const reply = Promise.withResolvers<FileReply>();
    remote.response = reply.promise;
    const result = action.openSource(location);
    expect(await Promise.race([remoteReadStarted.promise, result])).toBeUndefined();
    return { result, finish: () => reply.resolve(remote.file) };
  }

  return {
    action,
    fileReads,
    local,
    location,
    origin,
    ownerReads,
    readable,
    remote,
    reveals,
    startPendingRead,
    target,
  };
}

describe("workspace source routing", () => {
  it("reveals only the matching owner's checkout in the host environment", async () => {
    const { action, fileReads, local, location, origin, ownerReads, remote, reveals, target } =
      setup();

    const result = action.openSource(location);
    expect(origin.captured).toEqual([target]);
    expect(await result).toEqual({ status: "completed" });
    expect(ownerReads).toContainEqual(target);
    expect(fileReads).toEqual([
      {
        environmentId: remote.environmentId,
        input: { cwd: remote.worktreePath, relativePath: path, includeSourceIdentity: true },
      },
    ]);
    expect(reveals).toEqual([
      expect.objectContaining({
        text: remote.file.contents,
        cwd: remote.worktreePath,
        target,
        projectId,
        path,
        line: location.line,
      }),
    ]);

    expect(await action.openSource({ ...location, checkoutDigest: local.checkoutDigest })).toEqual({
      status: "refused",
      reason: "source-changed",
    });
    expect(ownerReads.every((ref) => ref.environmentId === remote.environmentId)).toBe(true);
    expect(fileReads.every((read) => read.environmentId === remote.environmentId)).toBe(true);

    const reads = ownerReads.length + fileReads.length;
    expect(
      await action.openSource({
        ...location,
        environmentId: local.environmentId,
        checkoutDigest: local.checkoutDigest,
      }),
    ).toEqual({ status: "refused", reason: "scope-mismatch" });
    expect(ownerReads.length + fileReads.length).toBe(reads);
    expect(reveals).toHaveLength(1);
  });

  it("refuses a file response without a server source identity", async () => {
    const { action, location, remote, reveals } = setup();
    const { sourceIdentity: _identity, ...unidentified } = remote.file;
    remote.response = Promise.resolve(unidentified);

    expect(await action.openSource(location)).toEqual({ status: "refused", reason: "unavailable" });
    expect(reveals).toEqual([]);
  });

  it("refuses a file whose server hash differs from the location hash", async () => {
    const { action, location, reveals } = setup();

    expect(await action.openSource({ ...location, sha256: "d".repeat(64) })).toEqual({
      status: "refused",
      reason: "source-changed",
    });
    expect(reveals).toEqual([]);
  });

  it("does not reveal or restore a superseded origin while a file read is pending", async () => {
    const { origin, reveals, startPendingRead } = setup();
    const { result, finish } = await startPendingRead();
    origin.active = false;
    finish();

    expect(await result).toEqual({ status: "refused", reason: "inactive" });
    expect(reveals).toEqual([]);
    expect(origin.restored).toBe(false);
  });

  it("aborts a pending read when a newer source request supersedes it", async () => {
    const { action, location, reveals, startPendingRead } = setup();
    const { result, finish } = await startPendingRead();
    const newer = action.openSource(location);
    finish();

    expect(await result).toEqual({ status: "refused", reason: "inactive" });
    expect(await newer).toEqual({ status: "completed" });
    expect(reveals).toHaveLength(1);
  });

  it("refuses to reveal a pending file read when read permission is revoked", async () => {
    const { readable, remote, reveals, startPendingRead } = setup();
    const { result, finish } = await startPendingRead();
    readable.delete(remote.environmentId);
    finish();

    expect(await result).toEqual({ status: "refused", reason: "permission-denied" });
    expect(reveals).toEqual([]);
  });

  it("refuses review sources without issuing an RPC", async () => {
    const { action, fileReads, ownerReads, reveals, target } = setup();

    expect(
      await action.openSource({
        kind: "review",
        ...target,
        projectId,
        host: "github.example",
        repository: "fixture/repo",
        number: 1,
        side: "head",
        commit: "e".repeat(40),
        path,
        sha256,
      }),
    ).toEqual({ status: "refused", reason: "unavailable" });
    expect(ownerReads).toEqual([]);
    expect(fileReads).toEqual([]);
    expect(reveals).toEqual([]);
  });
});
