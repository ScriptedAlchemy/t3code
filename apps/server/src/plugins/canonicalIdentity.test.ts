import { describe, expect, it } from "@effect/vitest";

import { canonicalJson, isStableId, stableId } from "./canonicalIdentity.ts";

const featureIdPattern = /^feature-[0-9a-f]{64}$/;

const opaqueStrings = [
  "\u00e9",
  "e\u0301",
  "\u00c9",
  "\u00e9 ",
  " \u00e9",
  "ab",
  "a b",
  "a\tb",
  "\ud800",
  "\ud801",
  "\udc00",
  "\ufffd",
  "\u{1f600}",
  "\u{1f601}",
];

describe("canonicalJson", () => {
  it("sorts object keys at every depth without reordering arrays", () => {
    const first = { z: { y: 2, x: 1 }, a: [{ b: 2, a: 1 }, { id: "second" }] };
    const reordered = { a: [{ a: 1, b: 2 }, { id: "second" }], z: { x: 1, y: 2 } };

    expect(canonicalJson(first)).toBe('{"a":[{"a":1,"b":2},{"id":"second"}],"z":{"x":1,"y":2}}');
    expect(canonicalJson(reordered)).toBe(canonicalJson(first));
    expect(canonicalJson({ ...first, a: [...first.a].reverse() })).not.toBe(canonicalJson(first));
  });

  it("distinguishes types, explicit null elements, and nesting", () => {
    expect(canonicalJson(1)).not.toBe(canonicalJson("1"));
    expect(canonicalJson([1, null, 2])).not.toBe(canonicalJson([1, 2]));
    expect(canonicalJson([[1, 2]])).not.toBe(canonicalJson([1, 2]));
  });

  it("round-trips opaque strings without normalizing or replacing code units", () => {
    const encoded = opaqueStrings.map(canonicalJson);

    expect(new Set(encoded).size).toBe(opaqueStrings.length);
    expect(encoded.map((entry) => JSON.parse(entry))).toEqual(opaqueStrings);
    expect(opaqueStrings.map(canonicalJson)).toEqual(encoded);
  });

  it("retains case and normalization variants in code-unit key order", () => {
    const entries = [
      ["E", 1],
      ["e", 2],
      ["e\u0301", 3],
      ["\u00e9", 4],
      ["\u{1f600}", 5],
      ["\ue000", 6],
    ] as const;
    const expected = '{"E":1,"e":2,"e\u0301":3,"\u00e9":4,"\u{1f600}":5,"\ue000":6}';

    expect(canonicalJson(Object.fromEntries(entries))).toBe(expected);
    expect(canonicalJson(Object.fromEntries([...entries].reverse()))).toBe(expected);
  });

  it("serializes empty and one-mebibyte values deterministically", () => {
    const large = "x".repeat(1024 * 1024);
    const encoded = canonicalJson(large);

    expect(canonicalJson("")).toBe('""');
    expect(canonicalJson({})).toBe("{}");
    expect(canonicalJson([])).toBe("[]");
    expect(JSON.parse(encoded)).toBe(large);
    expect(canonicalJson(large)).toBe(encoded);
  });
});

describe("stableId", () => {
  it("preserves the persisted digest for a known tuple", () => {
    expect(stableId("a", "b")).toBe(
      "feature-0473ef2dc0d324ab659d3580c1134e9d812035905c4781fdd6d529b0c6860e13",
    );
  });

  it("distinguishes part counts, order, and boundaries even in escaped text", () => {
    const tuples = [
      ["a", "b"],
      ["b", "a"],
      ["a\u0000b"],
      ["ab"],
      ["a,b"],
      [],
      [""],
      ["", ""],
      ['a"', "b"],
      ["a", '"b'],
      ["a\\", "b"],
      ["a", "\\b"],
      ["a,b", "c"],
      ["a", "b,c"],
      ['["a","b"]'],
      ['["a', 'b"]'],
    ];
    const ids = tuples.map((parts) => stableId(...parts));

    expect(new Set(ids).size).toBe(tuples.length);
    for (const id of ids) expect(id).toMatch(featureIdPattern);
  });

  it("keeps opaque identity strings distinct and stable", () => {
    const ids = opaqueStrings.map((value) => stableId(value));

    expect(new Set(ids).size).toBe(opaqueStrings.length);
    expect(opaqueStrings.map((value) => stableId(value))).toEqual(ids);
  });

  it("hashes a one-mebibyte part deterministically and includes its final byte", () => {
    const prefix = "x".repeat(1024 * 1024 - 1);
    const id = stableId(`${prefix}a`);

    expect(id).toMatch(featureIdPattern);
    expect(stableId(`${prefix}a`)).toBe(id);
    expect(stableId(`${prefix}b`)).not.toBe(id);
  });

  it("recognizes only the exact form it returns", () => {
    const id = stableId("a", "b");
    const digits = id.slice("feature-".length);
    expect(isStableId(id)).toBe(true);
    // The database holds each of these apart from the ID. Callers trim an ID before asking.
    for (const other of [
      `feature-${digits.toUpperCase()}`,
      `Feature-${digits}`,
      id.slice(0, -1),
      `${id}0`,
      ` ${id}`,
      `${id} `,
      `${id}\n`,
      `x\n${id}`,
      `${id}\nx`,
      `x${id}`,
      id.replace("-", "_"),
      digits,
      id.replace("feature", "fe\u0430ture"),
      `launch:${id}`,
    ])
      expect([other, isStableId(other)]).toEqual([other, false]);
  });
});
