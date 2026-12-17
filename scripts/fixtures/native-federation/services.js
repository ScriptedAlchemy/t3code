import { defineNativePlugin } from "@t3tools/plugin-api/native";
import {
  FeatureServiceInvocation,
  implementFeatureService,
} from "@t3tools/plugin-api/feature-services";
import * as Effect from "effect/Effect";
import { createElement } from "react";
import { View } from "react-native";

import { notesService } from "./notesService";

export const nativePlugin = defineNativePlugin(
  { pluginId: "example/native-services", releaseId: "v1", hostApiVersion: "1" },
  [],
  { react: createElement, reactNative: View, effect: Effect.succeed },
  [
    implementFeatureService({
      localId: "note",
      definition: notesService,
      acquire: Effect.succeed((text) =>
        Effect.gen(function* () {
          const invocation = yield* FeatureServiceInvocation;
          if (invocation.scope.type !== "thread")
            return yield* Effect.fail("A thread scope is required.");
          return `${text} for ${invocation.scope.threadId}`;
        }),
      ),
    }),
  ],
);
