import { describe, expect, it } from "vite-plus/test";
import type { PluginSearchResult } from "@t3tools/plugin-api/ui";
import { queryPluginSource } from "./queryPluginSource";

const row = (id: string): PluginSearchResult => ({
  id,
  title: "Review",
  pageId: "example/plugin/view",
});

describe("extension search source", () => {
  it("forwards bounded opaque project cursors containing long unicode keys", async () => {
    const cursor = JSON.stringify({
      pluginId: "example",
      collectionId: "decisions",
      environmentId: "env",
      projectId: "project",
      revision: 140,
      prefix: "",
      afterKey: "360/" + "界".repeat(360) + "/9007199254740990",
    });
    expect(cursor.length).toBeGreaterThan(256);
    expect(new TextEncoder().encode(cursor).length).toBeLessThan(4096);
    const cursors: (string | undefined)[] = [];
    const results: PluginSearchResult[] = [];
    await queryPluginSource(
      async (request) => {
        cursors.push(request.cursor);
        return request.cursor
          ? { results: [row("older-match")] }
          : { results: [], nextCursor: cursor };
      },
      "needle",
      {},
      new AbortController().signal,
      (page) => results.push(...page),
    );
    expect(cursors).toEqual([undefined, cursor]);
    expect(results.map((result) => result.id)).toEqual(["older-match"]);

    let calls = 0;
    await queryPluginSource(
      async () => {
        calls++;
        return { results: [], nextCursor: "x".repeat(4097) };
      },
      "needle",
      {},
      new AbortController().signal,
      () => {},
    );
    expect(calls).toBe(1);
  });

  it("keeps a long destination key whole while still bounding result IDs", async () => {
    const destination = {
      pageId: "example/plugin/view",
      resultKey: "decision:9007199254740991:p:" + "55WM".repeat(360),
    };
    const results: PluginSearchResult[] = [];
    await queryPluginSource(
      async () => ({
        results: [
          { id: "saved", title: "Saved decision", destination },
          { id: "x".repeat(129), title: "Oversized ID", destination },
        ],
      }),
      "decision",
      {},
      new AbortController().signal,
      (page) => results.push(...page),
    );
    expect(results).toEqual([{ id: "saved", title: "Saved decision", destination }]);
  });

  it("caps page size and cursor count, skips malformed records, and deduplicates IDs", async () => {
    const pages: PluginSearchResult[][] = [];
    const cursors: (string | undefined)[] = [];
    await queryPluginSource(
      async ({ cursor, limit }) => {
        cursors.push(cursor);
        expect(limit).toBe(10);
        return {
          results: [
            row("same"),
            row(""),
            ...Array.from({ length: 20 }, (_, i) => row(cursors.length + "-" + i)),
          ],
          nextCursor: String(cursors.length),
        };
      },
      "review",
      {},
      new AbortController().signal,
      (page) => pages.push([...page]),
    );
    expect(cursors).toEqual([undefined, "1", "2"]);
    expect(pages.map((page) => page.length)).toEqual([9, 8, 8]);
  });
  it("stops on repeated cursors and preserves earlier pages on errors", async () => {
    let calls = 0;
    const signal = new AbortController().signal;
    await queryPluginSource(
      async () => ({ results: [row(String(++calls))], nextCursor: "same" }),
      "q",
      {},
      signal,
      () => {},
    );
    expect(calls).toBe(2);
    const hits: string[] = [];
    await expect(
      queryPluginSource(
        async ({ cursor }) => {
          if (cursor) throw new Error("source closed");
          return { results: [row("first")], nextCursor: "next" };
        },
        "q",
        {},
        signal,
        (page) => hits.push(...page.map((r) => r.id)),
      ),
    ).rejects.toThrow("source closed");
    expect(hits).toEqual(["first"]);
  });
  it("does not dispatch a queued query if the owner changes first", async () => {
    const controller = new AbortController();
    let called = false;
    const queued = queryPluginSource(
      async () => {
        called = true;
        return { results: [] };
      },
      "private query",
      {},
      controller.signal,
      () => {},
    );
    controller.abort();
    await expect(queued).rejects.toMatchObject({ name: "AbortError" });
    expect(called).toBe(false);
  });

  it("discards a page from a source that completes after cancellation", async () => {
    const controller = new AbortController();
    const pages: PluginSearchResult[] = [];
    await expect(
      queryPluginSource(
        async ({ signal }) => {
          expect(signal.aborted).toBe(false);
          controller.abort();
          expect(signal.aborted).toBe(true);
          return { results: [row("late")] };
        },
        "q",
        {},
        controller.signal,
        (page) => pages.push(...page),
      ),
    ).rejects.toThrow();
    expect(pages).toEqual([]);
  });
});
