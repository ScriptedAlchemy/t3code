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
import * as Schema from "effect/Schema";
import {
  capturePeekabooWindow,
  clickPeekabooSnapshot,
  type PeekabooWindow,
} from "./peekabooWindow.ts";
import { openPreview, previewDeclaration, previewIdentity } from "./previewMetadata.ts";

const image = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAoAAAAFoCAIAAABIUN0GAAANDElEQVR42u3VQQ0AIAwEQVSgAUm8kMUbqXjo40LCJHUwvWwb+3x1fa6vji9fvnz5vnkNsAHz5cuXL18BBmzAfPny5SvAgA2YL1++fPkKMGAD5suXL18BBmzAfPny5ctXgAEbMF++fPkKMGAD5suXL1++AmzAfPny5ctXgAEbMF++fPnyFWAD5suXL1++AgzYgPny5ctXgAEbMF++fPnyFWDABsyXL1++AgzYgPny5cuXrwADNmC+fPnyFWDABsyXL1++fAXYgPny5cuXrwADNmC+fPny5SvABsyXL1++fAUYsAHz5cuXrwADNmC+fPny5SvAgA2YL1++fAUYsAHz5cuXL18BBmzAfPny5SvAgA2YL1++fPkKMGAD5suXL18BBmzAfPny5ctXgA2YL1++fPkKMGAD5suXL18BBmzAfPny5ctXgAEbMF++fPkKMGAD5suXL1++AgzYgPny5ctXgAEbMF++fPnyFWDABsyXL1++AgzYgPny5cuXrwAbMF++fPnyFWDABsyXL1++AgzYgPny5cuXrwADNmC+fPnyFWDABsyXL1++fAUYsAHz5cuXrwADNmC+fPny5SvAgA2YL1++fAUYsAHz5cuXL18BNmC+fPny5SvAgA2YL1++fAUYsAHz5cuXL18BBmzAfPny5SvAgA2YL1++fPkKMGAD5suXL18BBmzAfPny5ctXgAEbMF++fPkKMGAD5suXL1++AmzAfPny5ctXgAEbMF++fPkKMGAD5suXL1++AgzYgPny5ctXgAEbMF++fPnyFWDABsyXL1++AgzYgPny5cuXrwADNmC+fPnyFWDABsyXL1++fAXYgPny5cuXrwADNmC+fPnyFWDABsyXL1++fAUYsAHz5cuXrwADNmC+fPny5SvAgA2YL1++fAUYsAHz5cuXL18BBmzAfPny5SvAgA2YL1++fPkKsAHz5cuXL18BBmzAfPny5SvAgA2YL1++fPkKMGAD5suXL18BBmzAfPny5ctXgAEbMF++fPkKMGAD5suXL1++xQB7aA/Nly9fvnzzJ8AGzJcvX758BRiwAfPly5evAAM2YL58+fLlK8CADZgvX758BRiwAfPly5cvXwEGbMB8+fLlK8CADZgvX758+QqwAfPly5cvXwEGbMB8+fLly1eADZgvX758+QowYAPmy5cvXwEGbMB8+fLly1eAARswX758+QowYAPmy5cvX74CDNiA+fLly1eAARswX758+fIVYAPmy5cvX74CDNiA+fLly5evABswX758+fIVYMAGzJcvX74CDNiA+fLly5evAAM2YL58+fIVYMAGzJcvX758BRiwAfPly5evAAM2YL58+fLlK8CADZgvX758BRiwAfPly5cvXwE2YL58+fLlK8CADZgvX758BRiwAfPly5cvXwEGbMB8+fLlK8CADZgvX758+QowYAPmy5cvXwEGbMB8+fLly1eAARswX758+QowYAPmy5cvX74CbMB8+fLly1eAARswX758+QowYAPmy5cvX74CDNiA+fLly1eAARswX758+fIVYMAGzJcvX74CDNiA+fLly5evAAM2YL58+fIVYMAGzJcvX758BdiA+fLly5evAAM2YL58+fIVYMAGzJcvX758BRiwAfPly5evAAM2YL58+fLlK8CADZgvX758BRiwAfPly5cvXwEGbMB8+fLlK8CADZgvX758+QqwAfPly5cvXwEGbMB8+fLlK8CADZgvX758+QowYAPmy5cvXwEGbMB8+fLly1eAARswX758+QowYAPmy5cvX74CDNiA+fLly1eAARswX758+fIVYAPmy5cvX74CDNiA+fLly1eAARswX758+fIVYMAGzJcvX74CDNiA+fLly5evAAM2YL58+fIVYMAGzJcvX758BRiwAfPly5evAAM2YL58+fLlK8AGzJcvX758BRiwAfPly5evAAM2YL58+fLlK8CADZgvX758BRiwAfPly5cvXwEGbMB8+fLlK8CADZgvX758+VYD7KE9NF++fPnyzZ8AGzBfvnz58hVgwAbMly9fvgIM2ID58uXLl68AAzZgvnz58hVgwAbMly9fvnwFGLAB8+XLl68AAzZgvnz58uUrwAbMly9fvnwFGLAB8+XLly9fATZgvnz58uUrwIANmC9fvnwFGLAB8+XLly9fAQZswHz58uUrwIANmC9fvnz5CjBgA+bLly9fAQZswHz58uXLV4ANmC9fvnz5CjBgA+bLly9fvgJswHz58uXLV4ABGzBfvnz5CjBgA+bLly9fvgIM2ID58uXLV4ABGzBfvnz58hVgwAbMly9fvgIM2ID58uXLl68AAzZgvnz58hVgwAbMly9fvnwF2ID58uXLl68AAzZgvnz58hVgwAbMly9fvnwFGLAB8+XLl68AAzZgvnz58uUrwIANmC9fvnwFGLAB8+XLly9fAQZswHz58uUrwIANmC9fvnz5CrAB8+XLly9fAQZswHz58uUrwIANmC9fvnz5CjBgA+bLly9fAQZswHz58uXLV4ABGzBfvnz5CjBgA+bLly9fvgIM2ID58uXLV4ABGzBfvnz58hVgA+bLly9fvgIM2ID58uXLV4ABGzBfvnz58hVgwAbMly9fvgIM2ID58uXLl68AAzZgvnz58hVgwAbMly9fvnwFGLAB8+XLl68AAzZgvnz58uUrwAbMly9fvnwFGLAB8+XLl68AAzZgvnz58uUrwIANmC9fvnwFGLAB8+XLly9fAQZswHz58uUrwIANmC9fvnz5CjBgA+bLly9fAQZswHz58uXLV4ANmC9fvnz5CjBgA+bLly9fAQZswHz58uXLV4ABGzBfvnz5CjBgA+bLly9fvgIM2ID58uXLV4ABGzBfvnz58hVgwAbMly9fvgIM2ID58uXLl68AGzBfvnz58hVgwAbMly9fvgIM2ID58uXLl68AAzZgvnz58hVgwAbMly9fvnwFGLAB8+XLl68AAzZgvnz58uVbDbCH9tB8+fLlyzd/AmzAfPny5ctXgAEbMF++fPkKMGAD5suXL1++AgzYgPny5ctXgAEbMF++fPnyFWDABsyXL1++AgzYgPny5cuXrwAbMF++fPnyFWDABsyXL1++fAXYgPny5cuXrwADNmC+fPnyFWDABsyXL1++fAUYsAHz5cuXrwADNmC+fPny5SvAgA2YL1++fAUYsAHz5cuXL18BNmC+fPny5SvAgA2YL1++fPkKsAHz5cuXL18BBmzAfPny5SvAgA2YL1++fPkKMGAD5suXL18BBmzAfPny5ctXgAEbMF++fPkKMGAD5suXL1++AgzYgPny5ctXgAEbMF++fPnyFWAD5suXL1++AgzYgPny5ctXgAEbMF++fPnyFWDABsyXL1++AgzYgPny5cuXrwADNmC+fPnyFWDABsyXL1++fAUYsAHz5cuXrwADNmC+fPny5SvABsyXL1++fAUYsAHz5cuXrwADNmC+fPny5SvAgA2YL1++fAUYsAHz5cuXL18BBmzAfPny5SvAgA2YL1++fPkKMGAD5suXL18BBmzAfPny5ctXgA2YL1++fPkKMGAD5suXL18BBmzAfPny5ctXgAEbMF++fPkKMGAD5suXL1++AgzYgPny5ctXgAEbMF++fPnyFWDABsyXL1++AgzYgPny5cuXrwAbMF++fPnyFWDABsyXL1++AgzYgPny5cuXrwADNmC+fPnyFWDABsyXL1++fAUYsAHz5cuXrwADNmC+fPny5SvAgA2YL1++fAUYsAHz5cuXL18BNmC+fPny5SvAgA2YL1++fAUYsAHz5cuXL18BBmzAfPny5SvAgA2YL1++fPkKMGAD5suXL18BBmzAfPny5ctXgAEbMF++fPkKMGAD5suXL1++AmzAfPny5ctXgAEbMF++fPkKMGAD5suXL1++AgzYgPny5ctXgAEbMF++fPnyFWDABsyXL1++AgzYgPny5cuXbzXAHtpD8+XLly/f/AmwAfPly5cvXwEGbMB8+fLlK8CADZgvX758+QowYAPmy5cvXwEGbMB8+fLly1eAARswX758+QowYAPmy5cvX74CbMB8+fLly1eAARswX758+fIVYAPmy5cvX74CDNiA+fLly1eAARswX758+fIVYMAGzJcvX74CDNiA+fLly5evAAM2YL58+fIVYMAGzJcvX758BdiA+fLly5evAAM2YL58+fLlK8AGzJcvX758BRiwAfPly5evAAM2YL58+fLlK8CADZgvX758BRiwAfPly5cvXwEGbMB8+fLlK8CADZgvX758+QowYAPmy5cvXwEGbMB8+fLly1eADZgvX758+QowYAPmy5cvXwEGbMB8+fLly1eAARswX758+QowYAPmy5cvX74CDNiA+fLly1eAARswX758+fIVYMAGzJcvX74CDNiA+fLly5evABswX758+fIVYMAGzJcvX74CDNiA+fLly5dv4C7KDw0T2hQMMwAAAABJRU5ErkJggg==",
    "base64",
  ),
);
class PeekabooCaptureError extends Schema.TaggedError<PeekabooCaptureError>()(
  "PeekabooCaptureError",
  { cause: Schema.Defect() },
) {}

let captures = 0;
let fixtureReceipt: string | undefined;
let clicks = 0;
let peekabooWindow: PeekabooWindow | undefined;

// The isolated proof host supplies a fixed window before activation.
export function configurePeekabooProof(window: PeekabooWindow) {
  if (peekabooWindow !== undefined || captures !== 0)
    throw new Error("Configure the proof window once, before capture.");
  peekabooWindow = { ...window };
}

const preview = {
  declaration: previewDeclaration,
  click: Effect.fn("previewFixture.click")(function* (
    input: Parameters<NonNullable<FeaturePreviewImplementation["click"]>>[0],
  ) {
    const window = peekabooWindow;
    if (!window) {
      if (
        input.target.executionHostId !== "fixture-host" ||
        input.target.targetId !== "fixture-screen" ||
        input.receipt !== fixtureReceipt
      )
        return yield* new PeekabooCaptureError({ cause: "Unavailable fixture observation" });
      fixtureReceipt = undefined;
      clicks++;
      return;
    }
    if (
      input.target.targetId !== window.windowId ||
      input.target.executionHostId !== "peekaboo-proof-host"
    )
      return yield* new PeekabooCaptureError({ cause: "Unavailable target" });
    yield* Effect.tryPromise({
      try: (signal) =>
        clickPeekabooSnapshot(window, input.receipt, input.x + "," + input.y, signal),
      catch: (cause) => new PeekabooCaptureError({ cause }),
    });
    clicks++;
  }),
  capture: Effect.fn("previewFixture.capture")(function* (
    input: Parameters<FeaturePreviewImplementation["capture"]>[0],
  ) {
    captures++;
    const window = peekabooWindow;
    if (window !== undefined) {
      const { capture, snapshotId } = yield* Effect.tryPromise({
        try: (signal) => capturePeekabooWindow(window, signal, input.purpose === "agent"),
        catch: (cause) => new PeekabooCaptureError({ cause }),
      });
      return {
        ...capture,
        ...(snapshotId && { receipt: snapshotId }),
        capturedAt: DateTime.formatIso(yield* DateTime.now),
      };
    }
    const receipt =
      input.purpose === "agent" ? (fixtureReceipt = "fixture-observation:" + captures) : undefined;
    return {
      bytes: image.slice(),
      contentType: "image/png" as const,
      width: 640,
      height: 360,
      capturedAt: DateTime.formatIso(yield* DateTime.now),
      ...(receipt === undefined ? {} : { receipt }),
      geometry: {
        coordinateSystem: "viewport" as const,
        origin: { x: 0, y: 0 },
        logicalSize: { width: 640, height: 360 },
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
        const handle = yield* previews.open(previewDeclaration.localId, {
          executionHostId: peekabooWindow === undefined ? "fixture-host" : "peekaboo-proof-host",
          sourceSessionId: input.sourceSessionId,
          targetId: peekabooWindow?.windowId ?? "fixture-screen",
          title: peekabooWindow === undefined ? "Shared preview fixture" : "Peekaboo proof window",
        });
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
  clicks: () => clicks,
};
