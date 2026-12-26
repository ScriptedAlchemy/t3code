import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts/chatAttachment";
import type {
  ActivityScope,
  WorkspaceObservation,
  WorkspaceResource,
} from "@t3tools/plugin-api/ui";
import { describe, expect, it } from "@rstest/core";

import {
  createWorkspaceObservationOwner,
  WORKSPACE_CAPTURE_LIMIT,
  WORKSPACE_RETAINED_CAPTURE_BYTES,
  WORKSPACE_RETAINED_CAPTURE_COUNT,
  type WorkspaceObservationOwner,
} from "./workspaceObservations";

const scope: ActivityScope = {
  environmentId: "environment-a",
  projectId: "project-a",
  threadId: "thread-a",
};
const resource = {
  kind: "file",
  environmentId: scope.environmentId,
  threadId: scope.threadId,
  path: "src/index.ts",
} satisfies WorkspaceResource;
const outsideResource = { ...resource, environmentId: "environment-b" };
const capturedAt = "2026-11-01T00:00:00.000Z";
const MiB = 1024 * 1024;

type CaptureInput = Parameters<WorkspaceObservationOwner["capture"]>[0];
type Current = Parameters<WorkspaceObservationOwner["resolve"]>[1];

function fixture() {
  const owner = createWorkspaceObservationOwner(scope);
  const connection = {};
  const current = {
    scope,
    connection,
    canAttach: true,
    resourceAllowed: (target: WorkspaceResource) =>
      target.environmentId === scope.environmentId && target.threadId === scope.threadId,
  } satisfies Current;
  const input = (id: string, overrides: Partial<Omit<CaptureInput, "id">> = {}): CaptureInput => ({
    id,
    label: "Current workspace file",
    resource,
    text: "displayed bytes",
    connection,
    ...overrides,
  });
  const take = (id: string, overrides?: Partial<Omit<CaptureInput, "id">>) => {
    const capture = owner.capture(input(id, overrides));
    if (capture === null) throw new Error(`Host did not capture ${id}`);
    return capture;
  };
  const takeImage = (id: string, size: number) =>
    take(id, {
      image: { blob: new Blob([new Uint8Array(size)], { type: "image/png" }), capturedAt },
    });
  return { owner, current, input, take, takeImage };
}

function fullOwner(overrides?: Partial<Omit<CaptureInput, "id">>) {
  const { owner, current, input, take } = fixture();
  const oldest = take("oldest", overrides);
  const others = Array.from({ length: WORKSPACE_RETAINED_CAPTURE_COUNT - 1 }, (_, index) =>
    take(`capture-${index}`),
  );
  function expectOldestEvictedNext() {
    expect(owner.resolve(oldest.observation, current)).toBe(oldest);
    const newest = take("newest");
    expect(owner.resolve(oldest.observation, current)).toStrictEqual({
      status: "refused",
      reason: "stale-observation",
    });
    for (const capture of [...others, newest]) {
      expect(owner.resolve(capture.observation, current)).toBe(capture);
    }
  }
  return { owner, current, input, take, oldest, others, expectOldestEvictedNext };
}

const stale = { status: "refused", reason: "stale-observation" } as const;

describe("workspace observations", () => {
  it("bounds text and freezes a copy of the observation without exposing the connection", () => {
    const { owner, current, take } = fixture();
    expect(WORKSPACE_CAPTURE_LIMIT).toBe(32_768);
    const displayedResource = { ...resource };
    const label = "l".repeat(512);
    const text = "x".repeat(WORKSPACE_CAPTURE_LIMIT);
    const selectionText = "s".repeat(WORKSPACE_CAPTURE_LIMIT);
    const capture = take("large", {
      label: `${label}extra`,
      resource: displayedResource,
      text: `${text}extra`,
      selectionText: `${selectionText}extra`,
    });
    displayedResource.path = "src/other.ts";
    expect(capture).toStrictEqual({
      observation: { id: "large", label, resource, selectionText },
      text,
      truncated: true,
    });
    expect(Object.isFrozen(capture.observation)).toBe(true);
    expect(Object.isFrozen(capture.observation.resource)).toBe(true);
    expect(owner.resolve(capture.observation, current)).toBe(capture);
  });

  it.each([false, true])("preserves upstream truncation (%s) for short text", (truncated) => {
    const { take } = fixture();
    expect(take("short", truncated ? { truncated } : {})).toStrictEqual({
      observation: { id: "short", label: "Current workspace file", resource },
      text: "displayed bytes",
      truncated,
    });
  });

  it("rejects captures from a different environment without replacing a retained capture", () => {
    const { owner, input, oldest, expectOldestEvictedNext } = fullOwner();
    expect(owner.capture(input(oldest.observation.id, { resource: outsideResource }))).toBeNull();
    expectOldestEvictedNext();
  });

  it.each(["environmentId", "projectId", "threadId"] as const)(
    "refuses a changed %s as inactive without changing retention",
    (field) => {
      const { owner, current, oldest, expectOldestEvictedNext } = fullOwner();
      expect(
        owner.resolve(oldest.observation, {
          ...current,
          scope: { ...scope, [field]: "different" },
          canAttach: false,
        }),
      ).toStrictEqual({ status: "refused", reason: "inactive" });
      expectOldestEvictedNext();
    },
  );

  it("refuses a resource outside the scope before checking attach permission", () => {
    const { owner, current, oldest, expectOldestEvictedNext } = fullOwner();
    expect(
      owner.resolve(
        { ...oldest.observation, resource: outsideResource },
        { ...current, canAttach: false, resourceAllowed: () => true },
      ),
    ).toStrictEqual({ status: "refused", reason: "scope-mismatch" });
    expectOldestEvictedNext();
  });

  it("refuses a resource the host no longer allows without changing retention", () => {
    const { owner, current, oldest, expectOldestEvictedNext } = fullOwner();
    expect(
      owner.resolve(oldest.observation, {
        ...current,
        canAttach: false,
        resourceAllowed: () => false,
      }),
    ).toStrictEqual({ status: "refused", reason: "scope-mismatch" });
    expectOldestEvictedNext();
  });

  it("refuses disabled attach permission before looking up the capture or connection", () => {
    const { owner, current, oldest, expectOldestEvictedNext } = fullOwner();
    const denied = { ...current, canAttach: false, connection: null };
    const refusal = { status: "refused", reason: "permission-denied" };
    expect(owner.resolve(oldest.observation, denied)).toStrictEqual(refusal);
    expect(owner.resolve({ ...oldest.observation, id: "invented" }, denied)).toStrictEqual(refusal);
    expectOldestEvictedNext();
  });

  const forgedFields = [
    ["id", { id: "invented" }],
    ["label", { label: "Fabricated label" }],
    ["selection text", { selectionText: "fabricated" }],
    ["resource", { resource: { ...resource, path: "private.env" } }],
  ] as const satisfies ReadonlyArray<readonly [string, Partial<WorkspaceObservation>]>;

  it.each(forgedFields)("refuses a fabricated %s without changing retention", (_, fields) => {
    const { owner, current, oldest, expectOldestEvictedNext } = fullOwner({
      selectionText: "actual selection",
    });
    const fabricated = { ...oldest.observation, ...fields };
    expect(owner.resolve(fabricated, current)).toStrictEqual(stale);
    expect(owner.resolve(fabricated, { ...current, connection: null })).toStrictEqual(stale);
    expectOldestEvictedNext();
  });

  it("refuses a plugin-made copy even when the observation metadata matches exactly", () => {
    const { owner, current, oldest, expectOldestEvictedNext } = fullOwner();
    const fabricated = { ...oldest.observation, resource: { ...oldest.observation.resource } };
    expect(owner.resolve(fabricated, current)).toStrictEqual(stale);
    expectOldestEvictedNext();
  });

  it.each([
    ["null", null],
    ["not an object", "malformed"],
    ["missing a string id", { label: "Current workspace file", resource }],
    ["missing a resource object", { id: "oldest", label: "label", resource: null }],
  ])("refuses a malformed observation (%s) without changing retention", (_, malformed) => {
    const { owner, current, expectOldestEvictedNext } = fullOwner();
    expect(owner.resolve(malformed as WorkspaceObservation, current)).toStrictEqual(stale);
    expectOldestEvictedNext();
  });

  it("checks attach permission before rejecting a malformed id on an allowed resource", () => {
    const { owner, current, oldest, expectOldestEvictedNext } = fullOwner();
    const malformed = { ...oldest.observation, id: null } as unknown as WorkspaceObservation;
    expect(owner.resolve(malformed, { ...current, canAttach: false })).toStrictEqual({
      status: "refused",
      reason: "permission-denied",
    });
    expectOldestEvictedNext();
  });

  it("refuses a revoked id and leaves other captures available", () => {
    const { owner, current, take } = fixture();
    const revoked = take("revoked");
    const retained = take("retained");
    owner.revoke(revoked.observation.id);
    expect(owner.resolve(revoked.observation, current)).toStrictEqual(stale);
    expect(owner.resolve(retained.observation, current)).toBe(retained);
  });

  it("refuses an old reference when its id is replaced with identical observation metadata", () => {
    const { owner, current, take } = fixture();
    const original = take("same-id");
    const replacement = take("same-id", { text: "new bytes" });
    expect(replacement.observation).toStrictEqual(original.observation);
    expect(owner.resolve(original.observation, current)).toStrictEqual(stale);
    expect(owner.resolve(replacement.observation, current)).toBe(replacement);
  });

  it("refuses a frame whose producer is no longer current without changing retention", () => {
    let paused = true;
    const { owner, current, oldest, expectOldestEvictedNext } = fullOwner({
      isCurrent: () => paused,
    });
    paused = false;
    expect(owner.resolve(oldest.observation, current)).toStrictEqual(stale);
    paused = true;
    expectOldestEvictedNext();
  });

  it.each([
    ["a replacement connection", {}],
    ["a null connection", null],
  ])("refuses %s as unavailable without consuming the capture", (_, connection) => {
    const { owner, current, oldest, expectOldestEvictedNext } = fullOwner();
    expect(owner.resolve(oldest.observation, { ...current, connection })).toStrictEqual({
      status: "refused",
      reason: "unavailable",
    });
    expectOldestEvictedNext();
  });

  it("clears every capture on disposal, rejects late records, and resumes empty", () => {
    const { owner, current, input, take } = fixture();
    const first = take("first");
    const second = take("second");
    expect(owner.isActive()).toBe(true);
    owner.dispose();
    expect(owner.isActive()).toBe(false);
    expect(owner.resolve(first.observation, current)).toStrictEqual({
      status: "refused",
      reason: "inactive",
    });
    const { id, label } = input("late");
    expect(owner.capture(input(id))).toBeNull();
    owner.resume();
    expect(owner.isActive()).toBe(true);
    for (const observation of [first.observation, second.observation, { id, label, resource }]) {
      expect(owner.resolve(observation, current)).toStrictEqual(stale);
    }
    const fresh = take("fresh");
    expect(owner.resolve(fresh.observation, current)).toBe(fresh);
  });

  it("evicts exactly the oldest capture when the count limit is exceeded", () => {
    expect(WORKSPACE_RETAINED_CAPTURE_COUNT).toBe(8);
    const { expectOldestEvictedNext } = fullOwner();
    expectOldestEvictedNext();
  });

  it("moves a replaced capture to newest without evicting another entry", () => {
    const { owner, current, take, oldest, others } = fullOwner();
    const replacement = take(oldest.observation.id, { label: "New revision" });
    expect(owner.resolve(oldest.observation, current)).toStrictEqual(stale);
    for (const capture of others) {
      expect(owner.resolve(capture.observation, current)).toBe(capture);
    }
    const newest = take("newest");
    const [nextOldest, ...survivors] = others;
    expect(owner.resolve(nextOldest!.observation, current)).toStrictEqual(stale);
    for (const capture of [...survivors, replacement, newest]) {
      expect(owner.resolve(capture.observation, current)).toBe(capture);
    }
  });

  it("evicts images by byte budget below the count limit, including when adding text", () => {
    const { owner, current, take, takeImage } = fixture();
    expect(WORKSPACE_RETAINED_CAPTURE_BYTES).toBe(16 * MiB);
    const first = takeImage("first", 9 * MiB);
    const second = takeImage("second", 9 * MiB);
    expect(owner.resolve(first.observation, current)).toStrictEqual(stale);
    expect(owner.resolve(second.observation, current)).toBe(second);
    const third = takeImage("third", 7 * MiB);
    expect(owner.resolve(second.observation, current)).toBe(second);
    const text = take("text");
    expect(owner.resolve(second.observation, current)).toStrictEqual(stale);
    expect(owner.resolve(third.observation, current)).toBe(third);
    expect(owner.resolve(text.observation, current)).toBe(text);
  });

  it("counts UTF-8 bytes of both retained text and its selection toward evictions", () => {
    const { owner, current, take, takeImage } = fixture();
    const first = takeImage("first", 9 * MiB);
    const second = takeImage("second", 7 * MiB - 5);
    expect(owner.resolve(first.observation, current)).toBe(first);
    const text = take("text", { text: "éé", selectionText: "é" });
    expect(owner.resolve(first.observation, current)).toStrictEqual(stale);
    expect(owner.resolve(second.observation, current)).toBe(second);
    expect(owner.resolve(text.observation, current)).toBe(text);
  });

  it("retains immutable image bytes without putting them in the observation", async () => {
    const { owner, current, take } = fixture();
    const bytes = new Uint8Array([1, 2, 3]);
    const blob = new Blob([bytes], { type: "image/png" });
    const preview = {
      kind: "preview",
      environmentId: scope.environmentId,
      threadId: scope.threadId,
      tabId: "browser-a",
    } satisfies WorkspaceResource;
    const capture = take("frame", { resource: preview, image: { blob, capturedAt } });
    bytes.fill(9);
    expect(capture).toStrictEqual({
      observation: { id: "frame", label: "Current workspace file", resource: preview },
      image: { blob, capturedAt },
    });
    expect(await capture.image?.blob.bytes()).toEqual(new Uint8Array([1, 2, 3]));
    expect(owner.resolve(capture.observation, current)).toBe(capture);
  });

  it("accepts a JPEG at the provider image size limit", () => {
    const { owner, current, take } = fixture();
    const blob = new Blob([new Uint8Array(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)], {
      type: "image/jpeg",
    });
    const capture = take("jpeg", { image: { blob, capturedAt } });
    expect(capture.image).toStrictEqual({ blob, capturedAt });
    expect(owner.resolve(capture.observation, current)).toBe(capture);
  });

  it.each([
    ["an empty image", 0, "image/png"],
    ["an unsupported type", 1, "image/svg+xml"],
    ["an oversized image", PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1, "image/png"],
  ])("rejects %s without replacing a retained capture", (_, size, type) => {
    const { owner, input, oldest, expectOldestEvictedNext } = fullOwner();
    const blob = new Blob([new Uint8Array(size)], { type });
    expect(owner.capture(input(oldest.observation.id, { image: { blob, capturedAt } }))).toBeNull();
    expectOldestEvictedNext();
  });
});
