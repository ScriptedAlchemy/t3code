import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { installer, writeCompanion } from "./featureCompanionFixture.ts";

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))(
  "feature companion Node-API floor",
  (it) => {
    it.effect("refuses a cached companion once the host Node-API falls below its minimum", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const source = yield* fs.makeTempDirectoryScoped();
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const { pin } = yield* writeCompanion(source, { hosted: true });
        const enabled = yield* (yield* installer(stateDir)).enable(source, pin);
        const activation = path.join(stateDir, "feature-artifacts", "activation.json");
        const before = yield* fs.readFileString(activation);

        const problem = "No companion variant supports darwin/arm64 with Node-API 7.";
        const downgraded = yield* installer(stateDir, 7);
        // The source is still readable, so only the Node-API floor prevents reuse of the cache.
        expect((yield* downgraded.enable(source, pin).pipe(Effect.flip)).message).toBe(problem);
        expect((yield* downgraded.stage(source, pin).pipe(Effect.flip)).message).toBe(problem);
        expect((yield* downgraded.status().pipe(Effect.flip)).message).toBe(problem);

        yield* fs.remove(source, { recursive: true });
        yield* downgraded.enable(source, pin).pipe(Effect.flip);
        expect(yield* fs.readFileString(activation)).toBe(before);

        // Refusal leaves the verified cache intact for a host that meets the floor again.
        const restored = yield* installer(stateDir, 8);
        expect(yield* restored.status()).toEqual(enabled);
        expect(yield* restored.enable(source, pin)).toEqual(enabled);
      }).pipe(Effect.scoped),
    );
  },
);
