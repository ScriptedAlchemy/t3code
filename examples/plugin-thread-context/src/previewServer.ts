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
  captureProofObservation,
  clickObservedProofWindow,
  ProofClickReceipt,
  type ProofCliOptions,
  type proofPoint,
  proofWindow as selectProofWindow,
  ProofWindowError,
  type ProofWindow,
} from "./proofWindow.ts";
import { openPreview, previewDeclaration, previewIdentity } from "./previewMetadata.ts";

const image = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNwAAAAQgBBKTf07wAAAABJRU5ErkJggg==",
    "base64",
  ),
);
class WindowProofError extends Schema.TaggedError<WindowProofError>()("WindowProofError", {
  cause: Schema.Defect(),
}) {}

const encodeClickReceipt = Schema.encodeEffect(ProofClickReceipt);
const decodeClickReceipt = Schema.decodeEffect(ProofClickReceipt);

let activated = false;
let captures = 0;
type Click = Parameters<NonNullable<FeaturePreviewImplementation["click"]>>[0];
const syntheticClicks: Array<Pick<Click, "receipt" | "x" | "y">> = [];
let nativeClickDispatched = false;
let blockedCapture:
  | { readonly blocked: Deferred.Deferred<void>; readonly cleaned: Deferred.Deferred<void> }
  | undefined;
let lateOpen: () => ReturnType<FeaturePreviews["Service"]["open"]> = () =>
  Effect.die("No invocation yet");
type WindowProofOptions = Omit<ProofCliOptions, "signal"> & {
  readonly clickAt?: ReturnType<typeof proofPoint>;
};
let windowProof: (WindowProofOptions & { readonly window: ProofWindow }) | undefined;

/**
 * Opt-in: the isolated proof host fixes one PID and window before activation. Nothing else
 * enables native capture, so the synthetic image stays the default for every other check.
 */
export function configureWindowProof(window: ProofWindow, options: WindowProofOptions = {}) {
  const selected = selectProofWindow(window);
  if (selected === undefined || windowProof !== undefined || activated || captures !== 0)
    throw new Error("Configure the proof window once, before activation.");
  const { platform, clickAt } = options;
  windowProof = {
    window: selected,
    ...(platform !== undefined && { platform }),
    ...(clickAt && { clickAt: { ...clickAt } }),
  };
}

// The child must exit before Stop can release the adapter's scope.
const runProofCli = <A>(start: (signal: AbortSignal) => Promise<A>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const controller = new AbortController();
      return { controller, run: start(controller.signal) };
    }),
    ({ run }) =>
      Effect.tryPromise({ try: () => run, catch: (cause) => new WindowProofError({ cause }) }),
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
  capture: Effect.fn("previewFixture.capture")(function* ({ target, purpose }) {
    const captureNumber = ++captures;
    if (blockedCapture) {
      const { blocked, cleaned } = blockedCapture;
      blockedCapture = undefined;
      yield* Effect.addFinalizer(() => Deferred.succeed(cleaned, undefined));
      yield* Deferred.succeed(blocked, undefined);
      return yield* Effect.never;
    }
    if (windowProof !== undefined) {
      const { window, platform, clickAt } = windowProof;
      if (target.targetId !== window.windowId)
        return yield* new WindowProofError({
          cause: "The preview target is not the proof window.",
        });
      const {
        capture: { snapshotId: _snapshotId, ...capture },
        receipt,
      } = yield* runProofCli((signal) =>
        captureProofObservation(window, { signal, ...(platform !== undefined && { platform }) }),
      );
      return {
        ...capture,
        capturedAt: DateTime.formatIso(yield* DateTime.now),
        ...(purpose === "agent" && clickAt && { receipt: yield* encodeClickReceipt(receipt) }),
      };
    }
    return {
      bytes: image.slice(),
      contentType: "image/png" as const,
      width: 1,
      height: 1,
      capturedAt: DateTime.formatIso(yield* DateTime.now),
      ...(purpose === "agent" && { receipt: "fixture-observation:" + captureNumber }),
      geometry: {
        coordinateSystem: "viewport" as const,
        origin: { x: 0, y: 0 },
        logicalSize: { width: 1, height: 1 },
        pixelScale: 1,
        rotation: 0 as const,
      },
    };
  }),
  click: Effect.fn("previewFixture.click")(function* ({ target, receipt, x, y }) {
    if (windowProof === undefined) {
      if (target.executionHostId !== "fixture-host" || target.targetId !== "fixture-screen")
        return yield* new WindowProofError({ cause: "The preview target is not synthetic." });
      syntheticClicks.push({ receipt, x, y });
      return;
    }
    const { window, platform, clickAt } = windowProof;
    if (
      target.executionHostId !== "window-proof-host" ||
      target.targetId !== window.windowId ||
      clickAt === undefined ||
      clickAt.x !== x ||
      clickAt.y !== y
    )
      return yield* new WindowProofError({
        cause: "The requested window or point is not enabled.",
      });
    const observation = yield* decodeClickReceipt(receipt);
    if (nativeClickDispatched)
      return yield* new WindowProofError({ cause: "The one proof click already dispatched." });
    nativeClickDispatched = true;
    const { effect } = yield* runProofCli((signal) =>
      clickObservedProofWindow(window, observation, clickAt, {
        signal,
        ...(platform !== undefined && { platform }),
      }),
    );
    if (effect === "unverifiable")
      return yield* new ProofWindowError({ reason: "input-uncertain" });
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
              executionHostId: windowProof === undefined ? "fixture-host" : "window-proof-host",
              sourceSessionId: input.sourceSessionId,
              targetId: windowProof?.window.windowId ?? "fixture-screen",
              title: windowProof === undefined ? "Shared preview fixture" : "Proof window",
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
  syntheticClicks: () => syntheticClicks.slice(),
  lateOpen: () => lateOpen(),
  blockNextCapture: (control: NonNullable<typeof blockedCapture>) => {
    blockedCapture = control;
  },
};
