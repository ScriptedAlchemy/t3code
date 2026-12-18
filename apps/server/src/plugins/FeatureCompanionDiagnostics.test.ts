import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { ProviderInstallationError } from "@t3tools/plugin-api/installation";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { installer, writeCompanion } from "./featureCompanionFixture.ts";

const absentActivation = [
  "No feature installation to disable.",
  "No previous feature installation to restore.",
];

// A missing source surfaces as a file-system NotFound on the path the installer tried to read.
const notFoundPath = (error: { readonly cause?: unknown }) => {
  const cause = error.cause as
    | { readonly reason?: { readonly _tag?: string; readonly pathOrDescriptor?: unknown } }
    | undefined;
  return cause?.reason?._tag === "NotFound" ? cause.reason.pathOrDescriptor : undefined;
};

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))(
  "feature companion diagnostics",
  (it) => {
    describe("without an activation", () => {
      it.effect("reports absent activation separately from a missing source", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const service = yield* installer(stateDir);
          const pin = "a".repeat(64);

          expect(yield* service.status()).toBeUndefined();
          expect((yield* service.disable().pipe(Effect.flip)).message).toBe(absentActivation[0]);
          expect((yield* service.rollback().pipe(Effect.flip)).message).toBe(absentActivation[1]);

          const missing = path.join(stateDir, "missing-source");
          const expectMissingSource = (failure: ProviderInstallationError) => {
            expect(absentActivation).not.toContain(failure.message);
            expect(notFoundPath(failure)).toBe(missing);
          };
          expectMissingSource(yield* service.stage(missing, pin).pipe(Effect.flip));
          expectMissingSource(yield* service.enable(missing, pin).pipe(Effect.flip));

          // An existing directory without the manifest names the manifest, not the directory.
          const empty = yield* fs.makeTempDirectoryScoped();
          const failure = yield* service.enable(empty, pin).pipe(Effect.flip);
          expect(notFoundPath(failure)).toBe(path.join(empty, "federation-artifacts.json"));

          // Failed acquisition must not invent an activation, so the absent-activation report holds.
          const activation = path.join(stateDir, "feature-artifacts", "activation.json");
          expect(yield* fs.exists(activation)).toBe(false);
          expect(yield* service.status()).toBeUndefined();
          expect((yield* service.disable().pipe(Effect.flip)).message).toBe(absentActivation[0]);
        }).pipe(Effect.scoped),
      );
    });

    it.effect("keeps reporting the active selection when a later source is missing", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const source = yield* fs.makeTempDirectoryScoped();
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const service = yield* installer(stateDir);
        const first = yield* writeCompanion(source, { hosted: true });
        const enabled = yield* service.enable(source, first.pin);
        const activation = path.join(stateDir, "feature-artifacts", "activation.json");
        const before = yield* fs.readFileString(activation);

        // The new pin is not cached, so the installer must read the source and find it gone.
        const next = yield* writeCompanion(source, { hosted: true, releaseId: "companion-v2" });
        yield* fs.remove(source, { recursive: true });
        const failure = yield* service.enable(source, next.pin).pipe(Effect.flip);
        expect(absentActivation).not.toContain(failure.message);
        expect(notFoundPath(failure)).toBe(source);

        expect(yield* fs.readFileString(activation)).toBe(before);
        expect(yield* service.status()).toEqual(enabled);
        expect((yield* service.rollback().pipe(Effect.flip)).message).toBe(absentActivation[1]);
        expect((yield* service.disable()).plugins[0]?.enabled).toBe(false);
      }).pipe(Effect.scoped),
    );
  },
);
