import { describe, expect, it } from "@rstest/core";
import { ComposerContextId, type PluginContextRecord } from "@t3tools/contracts/composerContext";
import { defineComposerContextCodec, type PluginSearchQuery } from "@t3tools/plugin-api/ui";
import type { RegisteredContextCodec } from "@t3tools/plugin-api/ui-registry";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import * as Schema from "effect/Schema";

import { createPluginRuntimeClient } from "./client.ts";
import {
  answerComposerContext,
  type ContextCodecPin,
  contextWithReceipts,
  draftPluginRecords,
  planPluginContextSend,
  pickPluginContext,
  pluginContextReceipts,
  pluginContextRecordFromChoice,
} from "./composerContext.ts";
import { hostContextActions, pickStillCurrent, pinsStillLive } from "./contextRules.ts";
import { createPluginRuntimeHost } from "./host.ts";
import {
  type ComposerContextAnswer,
  type ComposerContextMount,
  pluginRuntimeDelivery,
} from "./protocol.ts";

const scope = { environmentId: "env", projectId: "p", threadId: "t" };
const source = { sourceId: "issue:7", sourceRevision: "r2" };
const reads: unknown[] = [];

const codec = defineComposerContextCodec({
  schemaVersion: 2,
  payload: Schema.String.check(Schema.isPattern(/^issue:\d+$/)),
  action: {
    label: "  Issue  ",
    search: async ({ query }) => [{ label: `Issue ${query}`, reference: `issue:${query}` }],
  },
  prepare: async (payload, { invoke }) => {
    reads.push(
      await invoke!(
        { localId: "read", version: "1", scope: "thread", access: "read" } as never,
        payload,
      ),
    );
    return { text: `Body of ${payload}`, sources: [source] };
  },
});

const entry = (overrides: Partial<RegisteredContextCodec> = {}): RegisteredContextCodec => ({
  id: "example/issues/issue",
  pluginId: "example/issues",
  releaseId: "r1",
  instanceId: 1,
  schemaVersion: 2,
  codec,
  ...overrides,
});

const pin: ContextCodecPin = {
  codecId: "example/issues/issue",
  pluginId: "example/issues",
  releaseId: "r1",
  schemaVersion: 2,
  generation: "g1",
};

const record = (overrides: Partial<PluginContextRecord> = {}) =>
  ({
    version: 1,
    kind: "plugin",
    contextId: "ctx1",
    label: "Issue 7",
    pluginId: "example/issues",
    codecId: "issue",
    schemaVersion: 2,
    required: true,
    scope,
    scopePolicy: "block",
    sources: [source],
    payload: "issue:7",
    ...overrides,
  }) as PluginContextRecord;

const prompt = (...records: PluginContextRecord[]) =>
  `See ${records.map((item) => formatComposerContextReference(item)).join(" ")}`;

const mount = (request: ComposerContextMount["request"]): ComposerContextMount => ({
  surface: "composer.context",
  scope,
  admitted: [{ pluginId: "example/issues", releaseId: "r1" }],
  feature: {
    owner: scope,
    config: { environment: { environmentId: "env" }, featurePlugins: [] },
    canRead: true,
    canReadFiles: false,
    canOperate: false,
  },
  request,
});

const echo = (async (_operation: unknown, input: unknown) => ({
  ok: true,
  value: input,
})) as PluginSearchQuery;
const invokeFor = () => echo;

describe("composer context codecs in the runtime", () => {
  it("prepares an admitted codec's records with its own release", async () => {
    reads.length = 0;
    const answer = await answerComposerContext(
      [entry()],
      mount({ kind: "prepare", records: [record()] }),
      invokeFor,
    );
    expect(answer).toEqual({
      kind: "prepared",
      prepared: [{ releaseId: "r1", text: "Body of issue:7", sources: [source] }],
    });
    expect(reads).toEqual([{ ok: true, value: "issue:7" }]);
  });

  it("answers unavailable for a codec it may not run or a payload it cannot decode", async () => {
    for (const [codecs, item] of [
      [[entry({ releaseId: "r0" })], record()],
      [[entry({ schemaVersion: 3 })], record()],
      [[entry()], record({ payload: "nonsense" })],
    ] as const)
      expect(
        await answerComposerContext(codecs, mount({ kind: "prepare", records: [item] }), invokeFor),
      ).toEqual({ kind: "unavailable" });
  });

  it("lists actions with web's label rule, searches and prepares a pick", async () => {
    expect(await answerComposerContext([entry()], mount({ kind: "actions" }), invokeFor)).toEqual({
      kind: "actions",
      actions: [{ codecId: "example/issues/issue", label: "Issue" }],
    });
    expect(
      await answerComposerContext(
        [entry()],
        mount({ kind: "search", codecId: "example/issues/issue", query: " 7 " }),
        invokeFor,
      ),
    ).toEqual({ kind: "choices", choices: [{ label: "Issue 7", reference: "issue:7" }] });
    const picked = await answerComposerContext(
      [entry()],
      mount({
        kind: "select",
        codecId: "example/issues/issue",
        choice: { label: "Issue 7", reference: "issue:7" },
      }),
      invokeFor,
    );
    expect(picked.kind === "prepared" && picked.prepared).toEqual([
      { releaseId: "r1", text: "Body of issue:7", sources: [source] },
    ]);
    expect(
      picked.kind === "prepared" &&
        pluginContextRecordFromChoice({
          scope,
          pin,
          choice: { label: "Issue 7", reference: "issue:7" },
          prepared: picked.prepared[0]!,
          contextId: "ctx9",
        }),
    ).toMatchObject({
      kind: "plugin",
      contextId: "ctx9",
      codecId: "issue",
      required: true,
      scopePolicy: "block",
      payload: "issue:7",
    });
  });
});

describe("sending plugin context from a native composer", () => {
  it("plans each referenced record through its live codec, as web does", () => {
    const optional = record({
      contextId: ComposerContextId.make("ctx2"),
      required: false,
      codecId: "gone",
    });
    expect(
      planPluginContextSend(scope, prompt(record(), optional), [record(), optional], [pin]),
    ).toEqual([
      { record: record(), pin },
      { record: optional, pin: null },
    ]);
  });

  it("refuses unreferenced, foreign or required records without a codec", () => {
    expect(planPluginContextSend(scope, "no links", [record()], [pin])).toBeNull();
    expect(planPluginContextSend(scope, prompt(record()), [record()], [])).toBeNull();
    const elsewhere = record({ scope: { ...scope, threadId: "other" } as never });
    expect(planPluginContextSend(scope, prompt(elsewhere), [elsewhere], [pin])).toBeNull();
  });

  it("builds web's receipts and refuses changed sources or another release", () => {
    const optional = record({
      contextId: ComposerContextId.make("ctx2"),
      required: false,
      codecId: "gone",
    });
    const plan = planPluginContextSend(
      scope,
      prompt(record(), optional),
      [record(), optional],
      [pin],
    )!;
    const prepared = { releaseId: "r1", text: "Body", sources: [source] };
    const receipts = pluginContextReceipts(scope, plan, [prepared])!;
    expect(receipts).toEqual([
      {
        kind: "plugin",
        version: 1,
        contextId: "ctx1",
        label: "Issue 7",
        payload: {
          pluginId: "example/issues",
          codecId: "issue",
          schemaVersion: 2,
          generation: "g1",
          scope,
          prepared,
        },
      },
      {
        kind: "plugin",
        version: 1,
        contextId: "ctx2",
        label: "Issue 7",
        payload: { pluginId: "example/issues", codecId: "gone", schemaVersion: 2 },
      },
    ]);
    expect(
      pluginContextReceipts(scope, plan, [
        { ...prepared, sources: [{ ...source, sourceRevision: "r3" }] },
      ]),
    ).toBeNull();
    expect(pluginContextReceipts(scope, plan, [{ ...prepared, releaseId: "r0" }])).toBeNull();
    // The draft's own records stay in the draft; only the send carries the receipts.
    const context = { version: 1 as const, records: [record(), optional] };
    expect(draftPluginRecords(contextWithReceipts(context, plan, receipts))).toEqual([]);
    expect(draftPluginRecords(context)).toEqual([record(), optional]);
  });

  it("refuses once a codec's release reloads while it read", () => {
    expect(pinsStillLive([pin], [pin])).toBe(true);
    expect(pinsStillLive([pin], [{ ...pin, generation: "g2" }])).toBe(false);
    expect(pinsStillLive([pin], [])).toBe(false);
  });

  it("reads only the admitted release over the bridge and takes the first answer", async () => {
    const context = mount({ kind: "prepare", records: [record()] });
    const answers: unknown[] = [];
    const asked: unknown[] = [];
    let client: ReturnType<typeof createPluginRuntimeClient>;
    const host = createPluginRuntimeHost({
      mount: context,
      theme: "light",
      locale: "en",
      handlers: () => ({
        "feature.invoke": async (params) => {
          asked.push(params.identity.pluginId);
          return { ok: true, value: 1 };
        },
      }),
      send: (message) => {
        const script = pluginRuntimeDelivery(message);
        client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
      },
      onState: () => {},
      onContextResult: (result) => answers.push(result),
    });
    client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
    const invoke = (pluginId: string) =>
      client.request("feature.invoke", {
        identity: { pluginId, releaseId: "r1", hostApiVersion: "1" },
        operation: { localId: "read", version: "1", scope: "thread", access: "read" },
        input: null,
        // The scope's ids are branded strings on the wire type.
        scope: scope as never,
      });
    expect(await invoke("example/issues")).toEqual({ ok: true, value: 1 });
    expect(await invoke("example/other")).toEqual({ ok: false, code: "forbidden" });
    expect(asked).toEqual(["example/issues"]);
    client.post({ _tag: "contextResult", result: { kind: "unavailable" } });
    client.post({ _tag: "contextResult", result: { kind: "prepared", prepared: [] } });
    expect(answers).toEqual([{ kind: "unavailable" }]);
  });
});

/**
 * One codec request as a mobile client runs it: a real host and a real runtime client, with the
 * page answering through the shared codec runner and reading over the bridged `feature.invoke`.
 */
function throughHost(
  request: ComposerContextMount["request"],
  codecs: ReadonlyArray<RegisteredContextCodec> = [entry()],
): Promise<ComposerContextAnswer> {
  const opened = mount(request);
  return new Promise((resolve) => {
    let client: ReturnType<typeof createPluginRuntimeClient>;
    const host = createPluginRuntimeHost({
      mount: opened,
      theme: "light",
      locale: "en",
      handlers: () => ({
        "feature.invoke": async (params) => ({ ok: true, value: `read ${String(params.input)}` }),
      }),
      send: (message) => {
        const script = pluginRuntimeDelivery(message);
        client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
      },
      onState: () => {},
      onContextResult: resolve,
    });
    client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
    client.onMount(({ mount: received }) => {
      if (received.surface !== "composer.context") return;
      const invoke = ((operation: never, input: unknown) =>
        client.request("feature.invoke", {
          identity: { pluginId: "example/issues", releaseId: "r1", hostApiVersion: "1" },
          operation,
          input,
          scope: scope as never,
        })) as PluginSearchQuery;
      void answerComposerContext(codecs, received, () => invoke).then((result) =>
        client.post({ _tag: "contextResult", result }),
      );
    });
    client.post({ _tag: "ready" });
  });
}

describe("picking plugin context through the runtime host", () => {
  const action = { codecId: "example/issues/issue", label: "Issue" };
  const ports = (
    draft: PluginContextRecord[],
    overrides: Partial<Parameters<typeof pickPluginContext>[1]> = {},
  ) => ({
    ask: async () => "7",
    search: async (codecId: string, query: string) => {
      const answer = await throughHost({ kind: "search", codecId, query });
      return answer.kind === "choices" ? answer.choices : null;
    },
    choose: async (_title: string, choices: ReadonlyArray<{ label: string; reference: string }>) =>
      choices[0] ?? null,
    select: async (codecId: string, choice: { label: string; reference: string }) => {
      const answer = await throughHost({ kind: "select", codecId, choice });
      return answer.kind === "prepared" && answer.prepared.length === 1
        ? pluginContextRecordFromChoice({
            scope,
            pin,
            choice,
            prepared: answer.prepared[0]!,
            contextId: `pick${draft.length}`,
          })
        : null;
    },
    insert: (record: PluginContextRecord) =>
      draft.length < 1 ? (draft.push(record), true) : false,
    ...overrides,
  });

  it("picks, reads through the bridge and sends the prepared receipt", async () => {
    reads.length = 0;
    const draft: PluginContextRecord[] = [];
    expect(await pickPluginContext(action, ports(draft))).toBe("inserted");
    expect(draft).toEqual([
      expect.objectContaining({
        kind: "plugin",
        contextId: "pick0",
        label: "Issue 7",
        payload: "issue:7",
        prepared: { releaseId: "r1", text: "Body of issue:7", sources: [source] },
      }),
    ]);
    // The codec's read crossed the host's bridge.
    expect(reads).toEqual([{ ok: true, value: "read issue:7" }]);
    // The same record then goes out as a send's receipt, read again through the host.
    const plan = planPluginContextSend(scope, prompt(draft[0]!), draft, [pin])!;
    const answer = await throughHost({
      kind: "prepare",
      records: plan.map(({ record }) => record),
    });
    if (answer.kind !== "prepared")
      throw new Error(`Expected a prepared answer, got ${answer.kind}`);
    expect(pluginContextReceipts(scope, plan, answer.prepared)).toEqual([
      expect.objectContaining({
        contextId: "pick0",
        payload: expect.objectContaining({ generation: "g1", prepared: answer.prepared[0] }),
      }),
    ]);
  });

  it("ends a pick that is cancelled, finds nothing, is refused or does not fit", async () => {
    expect(await pickPluginContext(action, ports([], { ask: async () => null }))).toBe("cancelled");
    expect(await pickPluginContext(action, ports([], { ask: async () => "   " }))).toBe(
      "cancelled",
    );
    expect(await pickPluginContext(action, ports([], { choose: async () => null }))).toBe(
      "cancelled",
    );
    expect(await pickPluginContext(action, ports([], { search: async () => [] }))).toBe("empty");
    // A release the host did not admit answers nothing over the bridge.
    expect(
      await pickPluginContext(
        action,
        ports([], {
          search: async (codecId, query) => {
            const answer = await throughHost({ kind: "search", codecId, query }, [
              entry({ releaseId: "r0" }),
            ]);
            return answer.kind === "choices" ? answer.choices : null;
          },
        }),
      ),
    ).toBe("unavailable");
    const full = [record()];
    expect(await pickPluginContext(action, ports(full))).toBe("full");
    expect(full).toEqual([record()]);
  });

  it("drops a pick whose draft was sent, locked or left while the user searched", async () => {
    // The composer shows draft "a" when the pick starts; what it shows when the pick lands varies.
    const landing = (draftKeyNow: string | null, canEditNow: boolean) => {
      const draft: PluginContextRecord[] = [];
      const outcome = pickPluginContext(
        action,
        ports(draft, {
          stillCurrent: () => pickStillCurrent({ draftKeyAtStart: "a", draftKeyNow, canEditNow }),
        }),
      );
      return outcome.then((ended) => ({ ended, draft }));
    };
    expect(await landing("a", true)).toEqual({ ended: "inserted", draft: [expect.anything()] });
    for (const [draftKeyNow, canEditNow] of [
      ["b", true],
      [null, true],
      ["a", false],
    ] as const)
      expect(await landing(draftKeyNow, canEditNow)).toEqual({ ended: "stale", draft: [] });
  });

  it("lists only codec ids and bounded labels for a page", () => {
    expect(
      hostContextActions([
        { codecId: "example/issues/issue", label: "  Issue  " },
        { codecId: "example/blank", label: "   " },
        { codecId: "", label: "Nameless" },
        { codecId: "example/long", label: "x".repeat(300) },
        ...Array.from({ length: 40 }, (_, index) => ({ codecId: `c${index}`, label: "More" })),
      ]),
    ).toEqual([
      { codecId: "example/issues/issue", label: "Issue" },
      { codecId: "example/long", label: "x".repeat(120) },
      ...Array.from({ length: 30 }, (_, index) => ({ codecId: `c${index}`, label: "More" })),
    ]);
  });
});
