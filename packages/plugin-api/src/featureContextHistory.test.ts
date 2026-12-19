import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  FeatureContextDeliveryPage,
  FeatureContextDeliveryQuery,
  FeatureContextItems,
  FeatureContextObservationPage,
  FeatureContextObservationQuery,
  FeatureContextReceipt,
} from "./featureContext.ts";

const source = { localId: "policy", sourceId: "policy/doc", sourceRevision: "core:2:17" };
const receipt = {
  deliveryId: "delivery-1",
  planDigest: "plan-1",
  phase: "start",
  runId: "run-1",
  attemptId: "attempt-1",
  messageId: "message-1",
  providerThreadId: "provider-thread-1",
  nativeThreadId: "native-thread-1",
  status: "uncertain",
  releaseId: "release-1",
  contributorId: "context/policy",
  contributorVersion: 1,
  sources: [source],
} as const;
const observation = {
  sequence: 1,
  kind: "delivery",
  receipt,
  nativeSession: { id: "session-1", continuityEpoch: 0, retention: "unknown" },
  contentErased: false,
} as const;
const cursor = ' {"format":1,"binding":"opaque+/=_-","epoch":0,"watermark":17,"position":8} ';

function roundTrip<A, I>(schema: Schema.Codec<A, I>, input: I) {
  const decoded = Schema.decodeUnknownSync(schema)(input);
  expect(decoded).toStrictEqual(input);
  expect(Schema.encodeSync(schema)(decoded)).toStrictEqual(input);
  return decoded;
}

function observations(count: number) {
  return Array.from({ length: count }, (_, index) => ({ ...observation, sequence: index + 1 }));
}

const utf8JsonBytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).byteLength;

describe("feature context history contracts", () => {
  it.each([
    ["delivery", FeatureContextDeliveryQuery],
    ["observation", FeatureContextObservationQuery],
  ] as const)(
    "bounds the %s query limit and cursor and preserves the opaque cursor",
    (_, schema) => {
      const decode = Schema.decodeUnknownSync(schema);
      const maxCursor = cursor.padEnd(2_048, " ");

      expect(decode({})).toStrictEqual({});
      roundTrip(schema, { limit: 1, cursor });
      roundTrip(schema, { limit: 100, cursor: maxCursor });
      for (const limit of [0, 101, 1.5, "10"]) {
        expect(() => decode({ limit })).toThrow(Schema.SchemaError);
      }
      expect(() => decode({ cursor: `${maxCursor}x` })).toThrow(Schema.SchemaError);
    },
  );

  it("bounds delivery query message, source, revision, and session filters", () => {
    const decode = Schema.decodeUnknownSync(FeatureContextDeliveryQuery);
    const messageId = "m".repeat(4_096);
    const id = "s".repeat(2_048);
    const sourceRevision = "r".repeat(2_048);

    roundTrip(FeatureContextDeliveryQuery, {
      messageId,
      source: { sourceId: id, sourceRevision },
      nativeSession: { id, continuityEpoch: 0 },
    });
    roundTrip(FeatureContextDeliveryQuery, { source: { sourceId: id }, nativeSession: { id } });

    for (const invalid of [
      { messageId: " " },
      { messageId: `${messageId}x` },
      { messageId: ` ${messageId}` },
      { source: { sourceId: "" } },
      { source: { sourceId: `${id}x` } },
      { source: { sourceId: id, sourceRevision: "" } },
      { source: { sourceId: id, sourceRevision: `${sourceRevision}x` } },
      { nativeSession: { id: "" } },
      { nativeSession: { id: `${id}x` } },
      { nativeSession: { id, continuityEpoch: -1 } },
    ]) {
      expect(() => decode(invalid)).toThrow(Schema.SchemaError);
    }
  });

  it("bounds delivery page item count and round-trips opaque and terminal cursors", () => {
    const decode = Schema.decodeUnknownSync(FeatureContextDeliveryPage);
    const page = {
      items: observations(100),
      watermark: 101,
      nextCursor: cursor.padEnd(2_048, " "),
      coverage: "unknown",
    } as const;

    roundTrip(FeatureContextDeliveryPage, page);
    roundTrip(FeatureContextDeliveryPage, {
      items: [],
      watermark: 101,
      nextCursor: null,
      coverage: "expired",
    });
    expect(() => decode({ ...page, items: observations(101) })).toThrow(Schema.SchemaError);
    expect(() => decode({ ...page, nextCursor: `${page.nextCursor}x` })).toThrow(
      Schema.SchemaError,
    );
  });

  it("bounds observation page item count and round-trips the opaque cursor", () => {
    const decode = Schema.decodeUnknownSync(FeatureContextObservationPage);
    const page = {
      items: observations(100),
      cursor: cursor.padEnd(2_048, " "),
      watermark: 101,
      hasMore: true,
    };

    roundTrip(FeatureContextObservationPage, page);
    expect(() => decode({ ...page, items: observations(101) })).toThrow(Schema.SchemaError);
    expect(() => decode({ ...page, cursor: `${page.cursor}x` })).toThrow(Schema.SchemaError);
  });

  it("round-trips expired and invalid-cursor resync reasons and rejects unknown reasons", () => {
    const decode = Schema.decodeUnknownSync(FeatureContextObservationPage);
    const page = { items: [], cursor, watermark: 17, hasMore: false };

    for (const resync of ["expired", "invalid-cursor"] as const) {
      roundTrip(FeatureContextObservationPage, { ...page, resync });
    }
    expect(() => decode({ ...page, resync: "unrecognized" })).toThrow(Schema.SchemaError);
  });

  it("preserves uncertain delivery and unknown retention without admitting retention claims", () => {
    const decode = Schema.decodeUnknownSync(FeatureContextDeliveryPage);
    const page = {
      items: [observation],
      watermark: 1,
      nextCursor: null,
      coverage: "unknown",
    } as const;

    roundTrip(FeatureContextDeliveryPage, page);
    for (const retention of ["retained", "not-retained"]) {
      expect(() =>
        decode({
          ...page,
          items: [{ ...observation, nativeSession: { ...observation.nativeSession, retention } }],
        }),
      ).toThrow(Schema.SchemaError);
    }
  });

  it("accepts 64 context items and rejects 65 even below the byte cap", () => {
    const decode = Schema.decodeUnknownSync(FeatureContextItems);
    const items = Array.from({ length: 65 }, (_, index) => ({
      ...source,
      localId: `item${index}`,
      text: "context",
    }));

    expect(utf8JsonBytes(items)).toBeLessThan(65_536);
    roundTrip(FeatureContextItems, items.slice(0, 64));
    expect(() => decode(items)).toThrow(Schema.SchemaError);
  });

  it("counts UTF-8 source metadata in the 65,536-byte contribution limit", () => {
    const decode = Schema.decodeUnknownSync(FeatureContextItems);
    const encode = Schema.encodeSync(FeatureContextItems);
    const item = { ...source, sourceRevision: "rév-17", text: "" };
    const atLimit = { ...item, text: "x".repeat(65_536 - utf8JsonBytes([item])) };
    const overLimit = { ...atLimit, sourceRevision: `${item.sourceRevision}x` };

    expect(utf8JsonBytes([atLimit])).toBe(65_536);
    expect(utf8JsonBytes([overLimit])).toBe(65_537);
    roundTrip(FeatureContextItems, [atLimit]);
    expect(() => decode([overLimit])).toThrow(Schema.SchemaError);
    expect(() => encode([overLimit])).toThrow(Schema.SchemaError);
  });

  it("round-trips the cited receipt revision and requires a well-formed revision for every source", () => {
    const decode = Schema.decodeUnknownSync(FeatureContextReceipt);
    const { sourceRevision: _, ...sourceWithoutRevision } = source;
    const maxRevision = "r".repeat(2_048);

    roundTrip(FeatureContextReceipt, receipt);
    roundTrip(FeatureContextReceipt, {
      ...receipt,
      sources: [{ ...source, sourceRevision: maxRevision }],
    });
    for (const citation of [
      sourceWithoutRevision,
      { ...source, sourceRevision: "" },
      { ...source, sourceRevision: 17 },
      { ...source, sourceRevision: `${maxRevision}x` },
    ]) {
      expect(() => decode({ ...receipt, sources: [citation] })).toThrow(Schema.SchemaError);
    }
  });
});
