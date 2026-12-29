import { expect, it } from "effect-rstest";
import * as Effect from "effect/Effect";

import * as McpToolExposure from "./McpToolExposure.ts";

const tool = (name: string) => ({ name, description: "Read a record", inputSchema: {} });

it.effect("ranks exact names and local IDs ahead of partial matches without exposing aliases", () =>
  Effect.gen(function* () {
    const target = {
      ...tool("t3_p_sample-kit_read-item"),
      searchTerms: ["read-item", "sample-kit.read-item", "inventory ledger"],
    };
    const exposure = McpToolExposure.make(
      () => [
        { ...tool("read-item"), isEnabled: () => false },
        ...Array.from({ length: 12 }, (_, i) => tool(`t3_p_sample-kit_read-item-${i}`)),
        target,
      ],
      () => Effect.void,
    );
    for (const query of [
      target.name,
      "mcp__t3-code__t3_p_sample-kit_read-item",
      "mcp__t3_code__t3_p_sample_kit_read_item",
      "sample-kit.read-item",
      "read-item",
      "inventory",
    ]) {
      const page = yield* exposure.search("session", query, { mode: "deferred-proxy" });
      expect(page.tools[0]).toEqual(tool(target.name));
    }
    expect(exposure.isListed("session", target.name)).toBe(false);
  }),
);

it.effect("loads and announces only the visible page for the requesting session", () =>
  Effect.gen(function* () {
    const visible = Array.from({ length: 13 }, (_, i) => tool(`record_${i}`));
    let announcements = 0;
    const exposure = McpToolExposure.make(
      () => [
        tool("tool_search"),
        tool("tool_call"),
        { ...tool("record_hidden"), isEnabled: () => false },
        ...visible,
      ],
      () =>
        Effect.sync(() => {
          announcements++;
        }),
    );
    const first = yield* exposure.search("session", "record");
    expect(first.nextCursor).toBeTruthy();
    expect(first.notice).toContain("3 omitted");
    expect(exposure.isListed("session", "record_10")).toBe(false);
    const last = yield* exposure.search("session", "record", { cursor: first.nextCursor });
    expect(last.nextCursor).toBeUndefined();
    expect(last.notice).toBeUndefined();
    expect([...first.tools, ...last.tools]).toEqual(
      visible.map(({ name, description }) => ({ name, description })),
    );
    expect(exposure.isListed("session", "record_10")).toBe(true);
    expect(exposure.isListed("other", "record_10")).toBe(false);
    expect(announcements).toBe(2);
  }),
);

it.effect(
  "counts pagination metadata in the proxy byte cap and resumes at the first omitted tool",
  () =>
    Effect.gen(function* () {
      const tools = [
        { ...tool("large_first"), inputSchema: { title: "é".repeat(3910) } },
        { ...tool("large_second"), description: "é".repeat(3900) },
        tool("large_last"),
      ];
      const exposure = McpToolExposure.make(
        () => tools,
        () => Effect.die("unexpected announcement"),
      );
      const mode = "deferred-proxy";
      const first = yield* exposure.search("session", "large", { mode });
      expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(8_000);
      expect(first.nextCursor).toBeTruthy();
      const second = yield* exposure.search("session", "large", { mode, cursor: first.nextCursor });
      expect(Buffer.byteLength(JSON.stringify(second))).toBeLessThanOrEqual(8_000);
      expect(second.tools[0]?.name).toBe("large_second");
    }),
);

it.effect.each(["deferred", "deferred-proxy"] as const)(
  "requires a restart when matches shift between %s pages",
  (mode) =>
    Effect.gen(function* () {
      const stable = Array.from({ length: 11 }, (_, i) => tool(`atlas_${i}`));
      let enabled = false;
      let announcements = 0;
      const exposure = McpToolExposure.make(
        () => [...stable, { ...tool("atlas"), isEnabled: () => enabled }],
        () =>
          Effect.sync(() => {
            announcements++;
          }),
      );
      for (const initial of [false, true]) {
        enabled = initial;
        const first = yield* exposure.search("session", "atlas", { mode });
        const cursor = first.nextCursor;
        expect(cursor).toBeTruthy();
        const before = announcements;
        enabled = !initial;
        const stale = yield* exposure.search("session", "atlas", { mode, cursor });
        expect(stale).toMatchObject({ tools: [], restartRequired: true });
        expect(stale.nextCursor).toBeUndefined();
        expect(stale.notice).toContain("Restart without a cursor");
        expect(announcements).toBe(before);
        expect(exposure.isListed("session", "atlas_10")).toBe(false);
      }
      const first = yield* exposure.search("session", "atlas", { mode });
      for (const [query, cursor] of [
        ["atl", first.nextCursor],
        ["atlas", "10.invalid"],
      ] as const) {
        const page = yield* exposure.search("session", query, { mode, cursor });
        expect(page.restartRequired).toBe(true);
      }
      const last = yield* exposure.search("session", "atlas", { mode, cursor: first.nextCursor });
      expect([...first.tools, ...last.tools].map((t) => t.name)).toEqual(stable.map((t) => t.name));
      expect(last.nextCursor).toBeUndefined();
    }),
);
