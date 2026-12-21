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
import * as Schema from "effect/Schema";
import {
  capturePeekabooWindow,
  peekabooWindow as selectPeekabooWindow,
  type PeekabooWindow,
} from "./peekabooWindow.ts";
import { openPreview, previewDeclaration, previewIdentity } from "./previewMetadata.ts";

const image = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNwAAAAQgBBKTf07wAAAABJRU5ErkJggg==",
    "base64",
  ),
);
class PeekabooCaptureError extends Schema.TaggedError<PeekabooCaptureError>()(
  "PeekabooCaptureError",
  { cause: Schema.Defect() },
) {}

let activated = false;
let captures = 0;
let blockedCapture:
  | { readonly blocked: Deferred.Deferred<void>; readonly cleaned: Deferred.Deferred<void> }
  | undefined;
let lateOpen: () => ReturnType<FeaturePreviews["Service"]["open"]> = () =>
  Effect.die("No invocation yet");
let peekabooProof: { readonly window: PeekabooWindow; readonly platform?: string } | undefined;

/**
 * Opt-in: the isolated proof host fixes one PID and window before activation. Nothing else
 * enables native capture, so the synthetic image stays the default for every other check.
 */
export function configurePeekabooProof(
  window: PeekabooWindow,
  options: { readonly platform?: string } = {},
) {
  const selected = selectPeekabooWindow(window);
  if (selected === undefined || peekabooProof !== undefined || activated || captures !== 0)
    throw new Error("Configure the proof window once, before activation.");
  peekabooProof = { ...options, window: selected };
}

// Interruption aborts the child and waits for it to exit, so a stopped capture leaves no process
// and no temporary frame behind.
const capturePeekaboo = (proof: NonNullable<typeof peekabooProof>, targetId: string) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const controller = new AbortController();
      const run =
        targetId === proof.window.windowId
          ? capturePeekabooWindow(proof.window, {
              signal: controller.signal,
              ...(proof.platform !== undefined && { platform: proof.platform }),
            })
          : Promise.reject(new Error("The preview target is not the proof window."));
      return { controller, run };
    }),
    ({ run }) =>
      Effect.tryPromise({ try: () => run, catch: (cause) => new PeekabooCaptureError({ cause }) }),
    ({ controller, run }) =>
      Effect.promise(() => {
        controller.abort();
        return run.then(
          () => undefined,
          () => undefined,
        );
      }),
  );

const preview = {
  declaration: previewDeclaration,
  capture: Effect.fn("previewFixture.capture")(function* ({ target }) {
    captures++;
    if (blockedCapture) {
      const { blocked, cleaned } = blockedCapture;
      blockedCapture = undefined;
      yield* Effect.addFinalizer(() => Deferred.succeed(cleaned, undefined));
      yield* Deferred.succeed(blocked, undefined);
      return yield* Effect.never;
    }
    if (peekabooProof !== undefined) {
      const { snapshotId: _snapshotId, ...capture } = yield* capturePeekaboo(
        peekabooProof,
        target.targetId,
      );
      return { ...capture, capturedAt: DateTime.formatIso(yield* DateTime.now) };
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
  activate: Effect.sync(() => {
    activated = true;
    return [
      implementFeatureOperation(openPreview, (input) =>
        Effect.gen(function* () {
          const previews = yield* FeaturePreviews;
          const open = () =>
            previews.open(previewDeclaration.localId, {
              executionHostId: peekabooProof === undefined ? "fixture-host" : "peekaboo-proof-host",
              sourceSessionId: input.sourceSessionId,
              targetId: peekabooProof?.window.windowId ?? "fixture-screen",
              title:
                peekabooProof === undefined ? "Shared preview fixture" : "Peekaboo proof window",
            });
          lateOpen = open;
          const handle = yield* open();
          const { observation } = yield* previews.observe(handle);
          return { handle, observation };
        }),
      ),
    ];
  }),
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
