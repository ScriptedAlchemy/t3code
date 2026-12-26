import {
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "effect-rstest";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, rs } from "@rstest/core";

const state = rs.hoisted(() => ({
  grantedEnvironments: new Set<string>(),
  create: rs.fn(),
  remove: rs.fn(),
}));
rs.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
rs.mock("./session", () => ({
  readEnvironmentScope: (environmentId: string, scope: string) =>
    scope === AuthOrchestrationOperateScope && state.grantedEnvironments.has(environmentId),
}));
rs.mock("@t3tools/client-runtime/state/attachments", () => ({
  ...actualT3toolsClientRuntimeStateAttachments,
  createAttachmentEnvironmentAtoms: () => ({
    createUploadUrl: { label: "create", run: state.create },
    remove: { label: "remove", run: state.remove },
  }),
}));

import { attachmentEnvironment } from "./attachments";
import * as actualT3toolsClientRuntimeStateAttachments from "@t3tools/client-runtime/state/attachments" with {
  rstest: "importActual",
};

const environmentId = EnvironmentId.make("secondary");
const registry = AtomRegistry.make();
beforeEach(() => {
  state.grantedEnvironments = new Set(["primary"]);
  state.create.mockReset().mockReturnValue(
    Effect.succeed({
      attachmentId: "pending",
      relativeUrl: "/upload",
      expiresAt: 1,
    }),
  );
  state.remove.mockReset().mockReturnValue(Effect.void);
});
afterEach(() => {
  rs.restoreAllMocks();
});

describe("attachment mutation grants", () => {
  it.effect("uses the attachment environment for both mint and deletion", () =>
    Effect.gen(function* () {
      const mintResult = yield* Effect.exit(
        attachmentEnvironment.createUploadUrl.run(registry, {
          environmentId,
          input: { name: "image.png", mimeType: "image/png", sizeBytes: 1 },
        }),
      );
      const removeResult = yield* Effect.exit(
        attachmentEnvironment.remove.run(registry, {
          environmentId,
          input: { attachmentId: "pending" },
        }),
      );
      for (const result of [mintResult, removeResult]) {
        expect(result._tag).toBe("Failure");
        if (result._tag !== "Failure") throw new Error("Expected permission denial");
        const error = Cause.squash<unknown>(result.cause);
        expect(error).toBeInstanceOf(EnvironmentAuthorizationError);
        expect(error).toMatchObject({ requiredScope: AuthOrchestrationOperateScope });
      }
      expect(state.create).not.toHaveBeenCalled();
      expect(state.remove).not.toHaveBeenCalled();
      state.grantedEnvironments.add("secondary");
      expect(
        (yield* Effect.exit(
          attachmentEnvironment.remove.run(registry, {
            environmentId,
            input: { attachmentId: "pending" },
          }),
        ))._tag,
      ).toBe("Success");
      expect(state.remove).toHaveBeenCalledOnce();
    }),
  );
});
