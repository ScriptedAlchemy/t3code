import type { ActivityScope, WorkspaceResource } from "@t3tools/plugin-api/ui";
import { describe, expect, it } from "vite-plus/test";

import { createWorkspaceObservationOwner, WORKSPACE_CAPTURE_LIMIT } from "./workspaceObservations";

const scope: ActivityScope = {
  environmentId: "environment-a",
  projectId: "project-a",
  threadId: "thread-a",
};
const resource: WorkspaceResource = {
  kind: "file",
  environmentId: scope.environmentId,
  threadId: scope.threadId,
  path: "src/index.ts",
};

function fixture() {
  const owner = createWorkspaceObservationOwner(scope);
  const connection = {};
  const capture = owner.capture({
    id: "capture-a",
    label: "Current workspace file",
    resource,
    text: "displayed bytes",
    connection,
  })!;
  const current = {
    scope,
    connection,
    canAttach: true,
    resourceAllowed: (target: WorkspaceResource) =>
      target.environmentId === scope.environmentId && target.threadId === scope.threadId,
  };
  return { owner, capture, current };
}

describe("workspace observations", () => {
  it("retains bounded host bytes and refuses fabricated or modified references", () => {
    const { owner, capture, current } = fixture();
    expect(owner.resolve(capture.observation, current)).toBe(capture);
    expect(owner.resolve({ ...capture.observation, id: "invented" }, current)).toEqual({
      status: "refused",
      reason: "stale-observation",
    });
    expect(
      owner.resolve(
        { ...capture.observation, resource: { ...resource, path: "private.env" } },
        current,
      ),
    ).toEqual({ status: "refused", reason: "stale-observation" });
    expect(owner.resolve({ ...capture.observation, selectionText: "fabricated" }, current)).toEqual(
      { status: "refused", reason: "stale-observation" },
    );
    const long = owner.capture({
      id: "large",
      label: "Large",
      resource,
      text: "x".repeat(WORKSPACE_CAPTURE_LIMIT + 5),
      connection: current.connection,
    })!;
    expect(long.text).toHaveLength(WORKSPACE_CAPTURE_LIMIT);
    expect(long.truncated).toBe(true);
  });

  it("fences target replacement, connection generations, permissions and thread scope", () => {
    const { owner, capture, current } = fixture();
    expect(owner.resolve(capture.observation, { ...current, connection: {} })).toEqual({
      status: "refused",
      reason: "stale-observation",
    });
    expect(owner.resolve(capture.observation, { ...current, connection: null })).toEqual({
      status: "refused",
      reason: "inactive",
    });
    expect(
      owner.resolve(capture.observation, { ...current, scope: { ...scope, threadId: "thread-b" } }),
    ).toEqual({ status: "refused", reason: "scope-mismatch" });
    expect(owner.resolve(capture.observation, { ...current, canAttach: false })).toEqual({
      status: "refused",
      reason: "permission-denied",
    });
    owner.revoke(capture.observation.id);
    expect(owner.resolve(capture.observation, current)).toEqual({
      status: "refused",
      reason: "stale-observation",
    });
  });

  it("revokes every mounted capture on teardown, including callbacks retained by an old plugin", () => {
    const { owner, capture, current } = fixture();
    owner.dispose();
    expect(owner.resolve(capture.observation, current)).toEqual({
      status: "refused",
      reason: "inactive",
    });
    expect(
      owner.capture({
        id: "late",
        label: "Late",
        resource,
        text: "late",
        connection: current.connection,
      }),
    ).toBeNull();
    owner.resume();
    expect(owner.resolve(capture.observation, current)).toEqual({
      status: "refused",
      reason: "stale-observation",
    });
  });

  it("keeps immutable bounded image bytes private and invalidates a resumed frame before effects run", async () => {
    const { owner, current } = fixture();
    const bytes = new Uint8Array([1, 2, 3]);
    const blob = new Blob([bytes], { type: "image/png" });
    let frozen = true;
    const input = {
      id: "frame",
      label: "Paused browser frame",
      resource: {
        kind: "preview",
        environmentId: scope.environmentId,
        threadId: scope.threadId,
        tabId: "browser-a",
      } as const,
      text: "",
      connection: current.connection,
      image: { blob, capturedAt: "2026-11-01T00:00:00.000Z" },
      isCurrent: () => frozen,
    };
    const capture = owner.capture(input)!;
    bytes.fill(9);
    expect([...new Uint8Array(await capture.image!.blob.arrayBuffer())]).toEqual([1, 2, 3]);
    expect(capture.observation).not.toHaveProperty("image");
    expect(owner.resolve(capture.observation, current)).toBe(capture);
    expect(owner.resolve(capture.observation, { ...current, canAttach: false })).toEqual({
      status: "refused",
      reason: "permission-denied",
    });
    expect(owner.resolve(capture.observation, { ...current, connection: {} })).toEqual({
      status: "refused",
      reason: "stale-observation",
    });
    frozen = false;
    expect(owner.resolve(capture.observation, current)).toEqual({
      status: "refused",
      reason: "stale-observation",
    });
    for (const rejected of [
      new Blob([], { type: "image/png" }),
      new Blob(["<svg/>"], { type: "image/svg+xml" }),
      new Blob([new Uint8Array(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1)], { type: "image/png" }),
    ]) {
      expect(owner.capture({ ...input, image: { ...input.image, blob: rejected } })).toBeNull();
    }
  });
});
import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts";
