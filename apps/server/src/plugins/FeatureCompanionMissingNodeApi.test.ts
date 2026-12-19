import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { installer, writeCompanion } from "./featureCompanionFixture.ts";

const missingNodeApiProblem = "No companion variant supports darwin/arm64 with Node-API NaN.";

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))(
  "feature companion with a missing host Node-API",
  (it) => {
    it.effect(
      "refuses a fresh stage and enable when Node-API is NaN and writes no activation",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const source = yield* fs.makeTempDirectoryScoped();
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const { pin } = yield* writeCompanion(source);
          // Number(process.versions.napi) is NaN when the host exposes no napi version.
          const missingNapi = yield* installer(stateDir, Number.NaN);

          const staged = yield* missingNapi.stage(source, pin).pipe(Effect.flip);
          expect(staged.message).toBe(missingNodeApiProblem);
          const enabled = yield* missingNapi.enable(source, pin).pipe(Effect.flip);
          expect(enabled.message).toBe(missingNodeApiProblem);

          const root = path.join(stateDir, "feature-artifacts");
          expect(yield* fs.exists(path.join(root, "activation.json"))).toBe(false);
          expect(yield* fs.exists(path.join(root, "locks", pin + ".json"))).toBe(false);
          expect(yield* missingNapi.status()).toBeUndefined();
        }).pipe(Effect.scoped),
    );

    it.effect(
      "leaves an existing activation byte-identical when a NaN enable refuses another release",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const source = yield* fs.makeTempDirectoryScoped();
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const first = yield* writeCompanion(source, { hosted: true });
          yield* (yield* installer(stateDir, 10)).enable(source, first.pin);
          const activation = path.join(stateDir, "feature-artifacts", "activation.json");
          const before = yield* fs.readFileString(activation);

          const second = yield* writeCompanion(source, { hosted: true, releaseId: "companion-v2" });
          const refusal = yield* (yield* installer(stateDir, Number.NaN))
            .enable(source, second.pin)
            .pipe(Effect.flip);
          expect(refusal.message).toBe(missingNodeApiProblem);

          expect(yield* fs.readFileString(activation)).toBe(before);
          const restored = yield* installer(stateDir, 10);
          expect((yield* restored.status())?.plugins[0]?.release.releaseId).toBe(first.releaseId);
        }).pipe(Effect.scoped),
    );
  },
);
