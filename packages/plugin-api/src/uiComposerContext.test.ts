import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";
import { defineComposerContextCodec } from "./uiComposerContext.ts";

it("keeps explicit search separate from decoding and preparing a selected reference", async () => {
  const reference = JSON.stringify({ id: 7 });
  const search = vi.fn(async () => [{ label: "Decision 7", reference }]);
  const prepare = vi.fn(({ id }: { id: number }) => ({
    text: `recall ${id}`,
    sources: [{ sourceId: String(id), sourceRevision: "r1" }],
  }));
  const codec = defineComposerContextCodec({
    schemaVersion: 1,
    payload: Schema.fromJsonString(Schema.Struct({ id: Schema.Int })),
    action: { label: "Attach", search },
    prepare,
  });
  const options = {
    scope: { environmentId: "one", projectId: "two", threadId: "three" },
    signal: new AbortController().signal,
    invoke: async () => ({ ok: false, code: "forbidden", retryable: false }) as const,
  };
  expect(() => codec.prepare("{}", options)).toThrow();
  expect(search).not.toHaveBeenCalled();
  const request = { ...options, query: "invoice" };
  const choices = await codec.action?.search(request);
  expect(search).toHaveBeenCalledWith(request);
  expect(prepare).not.toHaveBeenCalled();
  expect(await codec.prepare(choices?.[0]?.reference, options)).toEqual({
    text: "recall 7",
    sources: [{ sourceId: "7", sourceRevision: "r1" }],
  });
  expect(prepare).toHaveBeenCalledWith({ id: 7 }, options);
});
