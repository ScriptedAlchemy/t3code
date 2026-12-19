import { describe, expect, it } from "vite-plus/test";
import type { PluginSearchResult } from "@t3tools/plugin-api/ui";
import { queryPluginSource } from "./queryPluginSource";

const row = (id: string): PluginSearchResult => ({
  id,
  title: "Review",
  pageId: "example/plugin/view",
});

describe("extension search source", () => {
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
