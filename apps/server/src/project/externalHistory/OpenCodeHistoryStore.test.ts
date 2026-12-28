import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "effect-rstest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { makeOpenCodeHistoryStore } from "./OpenCodeHistoryStore.ts";
import { makeHistoryFixture } from "./historyFixture.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("OpenCode local history", (it) => {
  it.effect(
    "reads current-schema user, assistant and tool text without reasoning or database writes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        const file = `${root}/opencode.db`;
        yield* Effect.sync(() => {
          const db = new NodeSqlite.DatabaseSync(file);
          try {
            db.exec(
              "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, parent_id TEXT, time_updated INTEGER); CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, data TEXT)",
            );
            db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?)").run(
              "session",
              "/project",
              "OpenCode conversation",
              null,
              1,
            );
            const insert = db.prepare("INSERT INTO session_message VALUES (?, 'session', ?, ?, ?)");
            insert.run("user", "user", 0, JSON.stringify({ text: "needle user" }));
            insert.run(
              "assistant",
              "assistant",
              1,
              JSON.stringify({
                content: [
                  {
                    type: "reasoning",
                    text: "hidden needle reasoning",
                    native: { opaque: "x".repeat(20_000_000) },
                  },
                  { type: "text", text: "needle answer" },
                  {
                    type: "tool",
                    id: "call",
                    name: "read",
                    state: {
                      input: { path: "src/index.ts" },
                      content: [{ type: "text", text: "needle tool output" }],
                    },
                  },
                ],
              }),
            );
          } finally {
            db.close();
          }
        });
        const before = yield* fs.readFile(file);
        const history = yield* makeHistoryFixture;
        const store = yield* makeOpenCodeHistoryStore(file, history.cache);
        const result = yield* history.search(store, {
          operation: "search",
          sourceId: "opencode",
          query: "needle",
        });
        expect(result.matches.map((m) => [m.itemId, m.role])).toEqual([
          ["user", "user"],
          ["assistant", "assistant"],
          ["assistant/tool/call", "tool"],
        ]);
        expect(result.matches.map((m) => m.excerpt).join("\n")).not.toContain("reasoning");
        expect(
          (yield* history.read(store, { operation: "read", ref: result.matches[2]!.ref })).text,
        ).toBe("read\nneedle tool output");
        expect(Buffer.from(yield* fs.readFile(file)).equals(Buffer.from(before))).toBe(true);
        expect(yield* fs.readDirectory(root)).toEqual(["opencode.db"]);
        yield* Effect.sync(() => {
          const db = new NodeSqlite.DatabaseSync(file);
          try {
            db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?)").run(
              "unrelated",
              "/project",
              "Another conversation",
              null,
              2,
            );
          } finally {
            db.close();
          }
        });
        expect(
          (yield* history.read(store, { operation: "read", ref: result.matches[2]!.ref })).text,
        ).toBe("read\nneedle tool output");
        yield* Effect.sync(() => {
          const db = new NodeSqlite.DatabaseSync(file);
          try {
            db.prepare("UPDATE session_message SET data = ? WHERE id = 'user'").run(
              JSON.stringify({ text: "Changed" }),
            );
          } finally {
            db.close();
          }
        });
        expect(
          (yield* history
            .read(store, { operation: "read", ref: result.matches[0]!.ref })
            .pipe(Effect.flip)).reason,
        ).toBe("changed");
      }).pipe(Effect.scoped),
  );

  it.effect("reads parts stored in their own table beside older inline parts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const file = `${root}/opencode.db`;
      const write = (run: (db: NodeSqlite.DatabaseSync) => void) =>
        Effect.sync(() => {
          const db = new NodeSqlite.DatabaseSync(file);
          try {
            run(db);
          } finally {
            db.close();
          }
        });
      const text = (value: string) => ({ type: "text", text: value });
      const reasoning = { type: "reasoning", text: "needle hidden" };
      const tool = (id: string, output: string) => ({
        type: "tool",
        id,
        name: "read",
        state: { content: [text(output)] },
      });
      yield* write((db) => {
        db.exec(
          "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, parent_id TEXT, time_updated INTEGER); CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, data TEXT)",
        );
        const session = db.prepare("INSERT INTO session_v2 VALUES (?, '/project', ?, ?, 1)");
        session.run("session", "Conversation", null);
        session.run("subagent", "Subagent", "session");
        const message = db.prepare("INSERT INTO session_message VALUES (?, ?, 'assistant', ?, ?)");
        const content = (...parts: ReadonlyArray<unknown>) => JSON.stringify({ content: parts });
        message.run("inline", "session", 0, content(text("inline needle"), tool("a", "needle a")));
        message.run("mixed", "session", 1, content(text("late needle"), tool("c", "needle c")));
        message.run("rows", "session", 2, content());
        message.run("child", "subagent", 0, content());
      });
      const history = yield* makeHistoryFixture;
      const store = yield* makeOpenCodeHistoryStore(file, history.cache);
      const search = (query: string) =>
        history.search(store, { operation: "search", sourceId: "opencode", query });
      expect((yield* search("rowonly")).matches).toEqual([]);

      // OpenCode adds the table when it is upgraded, after this store was opened.
      yield* write((db) => {
        db.exec(
          "CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, data TEXT, PRIMARY KEY (message_id, ordinal))",
        );
        const insert = db.prepare("INSERT INTO session_part VALUES (?, ?, ?, ?, ?)");
        const part = (message: string, session: string, ordinal: number, data: { type: string }) =>
          insert.run(message, session, ordinal, data.type, JSON.stringify(data));
        part("rows", "session", 10, text("rowonly end"));
        part("rows", "session", 2, tool("d", "needle d"));
        part("rows", "session", 1, text("needle start"));
        part("rows", "session", 0, reasoning);
        part("rows", "subagent", 3, text("needle from another session"));
        part("mixed", "session", 0, text("early needle"));
        part("mixed", "session", 1, tool("b", "needle b"));
        part("child", "subagent", 0, text("needle child"));
      });
      const before = yield* fs.readFile(file);
      const { matches } = yield* search("needle");
      expect(matches.map((match) => [match.itemId, match.excerpt])).toEqual([
        ["inline", "inline needle"],
        ["inline/tool/a", "read\nneedle a"],
        ["mixed", "early needle\nlate needle"],
        ["mixed/tool/b", "read\nneedle b"],
        ["mixed/tool/c", "read\nneedle c"],
        ["rows", "needle start\nrowonly end"],
        ["rows/tool/d", "read\nneedle d"],
      ]);
      const [only] = (yield* search("rowonly")).matches;
      expect((yield* history.read(store, { operation: "read", ref: only!.ref })).text).toBe(
        "needle start\nrowonly end",
      );
      expect(Buffer.from(yield* fs.readFile(file)).equals(Buffer.from(before))).toBe(true);
      expect(yield* fs.readDirectory(root)).toEqual(["opencode.db"]);
      yield* write((db) => {
        db.prepare(
          "UPDATE session_part SET data = ? WHERE message_id = 'rows' AND ordinal = 1",
        ).run(JSON.stringify(text("needle changed")));
      });
      expect(
        (yield* history.read(store, { operation: "read", ref: only!.ref }).pipe(Effect.flip))
          .reason,
      ).toBe("changed");
    }).pipe(Effect.scoped),
  );

  it.effect("does not let the raw JSON prefilter hide escaped or case-folded matches", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const file = `${root}/opencode.db`;
      const samples = [
        ["unicode-escape", String.raw`\u006e\u0065\u0065\u0064\u006c\u0065`, "needle"],
        ["slash-escape", String.raw`left\/right`, "left/right"],
        ["unicode-fold", "Kſ", "ks"],
      ] as const;
      yield* Effect.sync(() => {
        const db = new NodeSqlite.DatabaseSync(file);
        try {
          db.exec(
            "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, parent_id TEXT, time_updated INTEGER); CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, data TEXT)",
          );
          for (const [id, encoded] of samples) {
            db.prepare(
              "INSERT INTO session_v2 VALUES (?, '/project', 'Conversation', NULL, 1)",
            ).run(id);
            db.prepare("INSERT INTO session_message VALUES (?, ?, 'user', 0, ?)").run(
              id,
              id,
              `{"text":"${encoded}"}`,
            );
          }
        } finally {
          db.close();
        }
      });
      const history = yield* makeHistoryFixture;
      const store = yield* makeOpenCodeHistoryStore(file, history.cache);
      for (const [id, , query] of samples) {
        const page = yield* history.search(store, {
          operation: "search",
          sourceId: "opencode",
          query,
        });
        expect(page.matches.map((match) => match.itemId)).toEqual([id]);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("rejects older OpenCode databases as an unsupported format", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const file = `${root}/opencode.db`;
      yield* Effect.sync(() => {
        const db = new NodeSqlite.DatabaseSync(file);
        try {
          db.exec("CREATE TABLE message (id TEXT, data TEXT)");
        } finally {
          db.close();
        }
      });
      const history = yield* makeHistoryFixture;
      expect((yield* makeOpenCodeHistoryStore(file, history.cache).pipe(Effect.flip)).reason).toBe(
        "unsupported",
      );
    }).pipe(Effect.scoped),
  );
});
