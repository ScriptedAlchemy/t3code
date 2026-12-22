import {
  FeaturePreviews,
  type FeaturePreviewImplementation,
} from "@t3tools/plugin-api/feature-preview";
import {
  implementFeatureOperation,
  type ServerFeaturePlugin,
} from "@t3tools/plugin-api/feature-server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import { openPreview, previewDeclaration, previewIdentity } from "./previewMetadata.ts";

const image = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNwAAAAQgBBKTf07wAAAABJRU5ErkJggg==",
    "base64",
  ),
);
let captures = 0;
let blockedCapture:
  | { readonly blocked: Deferred.Deferred<void>; readonly cleaned: Deferred.Deferred<void> }
  | undefined;
let lateOpen: () => ReturnType<FeaturePreviews["Service"]["open"]> = () =>
  Effect.die("No invocation yet");

const preview = {
  declaration: previewDeclaration,
  capture: Effect.fn("previewFixture.capture")(function* () {
    captures++;
    if (blockedCapture) {
      const { blocked, cleaned } = blockedCapture;
      blockedCapture = undefined;
      yield* Effect.addFinalizer(() => Deferred.succeed(cleaned, undefined));
      yield* Deferred.succeed(blocked, undefined);
      return yield* Effect.never;
    }
    return {
      bytes: image.slice(),
      contentType: "image/png" as const,
      width: 1,
      height: 1,
      capturedAt: DateTime.formatIso(yield* DateTime.now),
      receipt: "fixture-observation:" + captures,
      geometry: {
        coordinateSystem: "viewport" as const,
        origin: { x: 0, y: 0 },
        logicalSize: { width: 1, height: 1 },
        pixelScale: 1,
        rotation: 0 as const,
      },
    };
  }),
} satisfies FeaturePreviewImplementation;
export const featurePlugin = {
  ...previewIdentity,
  target: "node",
  previews: [preview],
  activate: Effect.succeed([
    implementFeatureOperation(openPreview, (input) =>
      Effect.gen(function* () {
        const previews = yield* FeaturePreviews;
        const open = () =>
          previews.open(previewDeclaration.localId, {
            executionHostId: "fixture-host",
            sourceSessionId: input.sourceSessionId,
            targetId: "fixture-screen",
            title: "Shared preview fixture",
          });
        lateOpen = open;
        const handle = yield* open();
        const { observation } = yield* previews.observe(handle);
        return { handle, observation };
      }),
    ),
  ]),
} satisfies ServerFeaturePlugin;
export const runtimeIdentity = {
  dateTimeNow: DateTime.now,
  FeaturePreviews,
  effectGen: Effect.gen,
  captures: () => captures,
  lateOpen: () => lateOpen(),
  blockNextCapture: (control: NonNullable<typeof blockedCapture>) => {
    blockedCapture = control;
  },
};
