import { expect, it } from "effect-rstest";
import * as Effect from "effect/Effect";
import { scopedTranscripts } from "./LocalHistory.ts";

it.effect("omits owned sessions in one batch and revokes retained readers after dispatch", () =>
  Effect.gen(function* () {
    const ids = ["owned-a", "mine", "owned-b"];
    const refs = ids.map((key) => ({ key, version: "1", updatedAt: 0 }));
    const lookups: Array<ReadonlyArray<string>> = [];
    let active = true;
    const transcripts = yield* scopedTranscripts(
      {
        listThreads: Effect.succeed(refs),
        nativeSessionId: (ref) => ref.key,
        loadThread: () => Effect.die("Reader was revoked"),
      },
      { operation: "search", sourceId: "local", query: "needle" },
      (keys) => {
        lookups.push(keys);
        return Effect.succeed(new Set(["owned-a", "owned-b"]));
      },
      () => active,
    );
    expect(lookups).toEqual([ids]);
    expect(transcripts.map((ref) => ref.key)).toEqual(["mine"]);
    active = false;
    expect((yield* transcripts[0]!.load.pipe(Effect.flip)).reason).toBe("disabled");
  }),
);
