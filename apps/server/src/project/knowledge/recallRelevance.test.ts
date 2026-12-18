import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import {
  NodeId,
  RunId,
  ThreadId,
  type OrchestrationV2NotificationSource,
} from "@t3tools/contracts";

import * as Sqlite from "../../persistence/Sqlite.ts";
import { makeStore } from "./persistence.ts";
import {
  recallTrigger,
  RECALL_MESSAGE_CHARS,
  rankRecallCandidates,
  type RecallFactText,
  type RecallMessage,
  type RecallTrigger,
  type RecallVocabulary,
} from "./recallRelevance.ts";

const CORPUS = 718;
const docsFor = (rare: ReadonlyArray<string>, common: ReadonlyArray<string>) => {
  const docs = new Map<string, number>();
  for (const term of rare) docs.set(term, 1);
  for (const term of common) docs.set(term, 200);
  return docs;
};

const documentCounts = docsFor(
  ["ledger", "labs", "toggle", "gates", "billing", "changes", "enable", "ship", "acme"],
  ["continue", "remaining", "work", "keep", "current", "structure", "place", "same", "checkout"],
);

interface RankingCase {
  readonly name: string;
  readonly text: string;
  readonly facts: ReadonlyArray<RecallFactText>;
  readonly ids: ReadonlyArray<string>;
  readonly corpusSize?: number;
}

const checkRankings = (cases: ReadonlyArray<RankingCase>, docs: RecallVocabulary["docs"]) =>
  Effect.gen(function* () {
    const store = yield* makeStore;
    const tokens = yield* store.tokenize(
      cases.flatMap(({ text, facts }) => [
        text.slice(0, RECALL_MESSAGE_CHARS),
        ...facts.map((fact) => [fact.content, ...fact.entities].join(" ")),
      ]),
    );
    for (const { name, text, facts, ids, corpusSize = CORPUS } of cases) {
      const ranked = rankRecallCandidates(text, facts, {
        corpusSize,
        docs,
        tokenize: (value) => tokens.get(value)!,
      });
      assert.deepEqual(
        ranked.filter((match) => match.passes).map((match) => match.fact.id),
        ids,
        name,
      );
    }
  }).pipe(Effect.provide(Sqlite.layerMemory));

const ledger: RecallFactText = {
  id: "ledger-labs",
  content: "The ledger labs toggle gates billing changes.",
  entities: ["ledger labs"],
};

const remaining: RecallFactText = {
  id: "remaining-work",
  content: "Continue the remaining work in the same checkout.",
  entities: ["checkout"],
};

const receipts: RecallFactText = {
  id: "receipt-archive",
  content:
    "Archive receipts preserve invoice timestamps during nightly exports and reconciliation.",
  entities: ["receipt archive"],
};

const facts = [ledger, remaining, receipts];

const filler = "Continue the remaining work and keep the current structure in place. ";
const boilerplate = filler.repeat(Math.ceil(240 / filler.length)).slice(0, 240);
const delegateBrief = `${boilerplate}Enable the ledger labs toggle before billing changes.`;

it.effect("ranks a fact the message actually names, and stays quiet otherwise", () => {
  assert.isAbove(boilerplate.length, 200);
  assert.isBelow(delegateBrief.length, 8_192);
  const buried = `${"padding ".repeat(2_000)}Enable the ledger labs toggle`;
  assert.isAbove(buried.indexOf("Enable"), 8_192);
  const cases = [
    {
      name: "delegate brief names the fact after the boilerplate",
      text: delegateBrief,
      ids: ["ledger-labs", "remaining-work"],
    },
    {
      name: "a narrow fact covers too little of a broad message",
      text: `${Array.from({ length: 300 }, (_, index) => `orchard${index}`).join(" ")} Enable the ledger labs toggle before billing changes.`,
      ids: [],
    },
    {
      name: "a short request fully covers a common fact",
      text: "continue with remaining work",
      ids: ["remaining-work"],
    },
    {
      name: "a short request fully covers a common fact in a larger project",
      text: "continue with remaining work",
      corpusSize: 2000,
      ids: ["remaining-work"],
    },
    {
      name: "generic language does not match a fact",
      text: "can you also do the work here",
      ids: [],
    },
    {
      name: "a person names the fact",
      text: "Enable the ledger labs toggle",
      ids: ["ledger-labs"],
    },
    {
      name: "the fact is named only past the character bound",
      text: buried,
      ids: [],
    },
  ];
  return checkRankings(
    cases.map((entry) => ({ ...entry, facts })),
    (term) => documentCounts.get(term) ?? 0,
  );
});

it("skips notices, collaborator messages, slash commands and current corrections", () => {
  const notificationTexts: Record<OrchestrationV2NotificationSource["kind"], string> = {
    command: "Background command finished (exit code 0) after the ledger labs toggle.",
    subagent: "Subagent finished the ledger labs toggle.",
    background_task: delegateBrief,
    system: delegateBrief,
    delegated_task: delegateBrief,
    monitor:
      "Checks failed: during exports, invoice timestamps in archive receipts were lost; preserve them.",
  };
  const cases: ReadonlyArray<{
    readonly message: RecallMessage;
    readonly trigger: RecallTrigger;
  }> = [
    ...Object.entries(notificationTexts).map(([kind, text]) => ({
      message: {
        text,
        notification: { source: { kind: kind as OrchestrationV2NotificationSource["kind"] } },
      },
      trigger: { recall: false, reason: "progress_notice" } as const,
    })),
    {
      message: {
        text: "Checks failed: during nightly exports, invoice timestamps in archive receipts were lost; preserve them.",
        notification: { source: { kind: "monitor" } },
      },
      trigger: { recall: false, reason: "progress_notice" },
    },
    {
      message: {
        text: "数据库连接池配置",
        notification: { source: { kind: "monitor" } },
      },
      trigger: { recall: false, reason: "progress_notice" },
    },
    {
      message: {
        text: "Completed the ledger labs toggle before billing changes.",
        delegatedCompletion: {
          parentRunId: RunId.make("parent-run"),
          generation: 1,
          taskIds: [NodeId.make("completed-task")],
        },
      },
      trigger: { recall: false, reason: "progress_notice" },
    },
    {
      message: {
        text: "Enable the ledger labs toggle",
        provenance: {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("peer-coordinator"),
        },
      },
      trigger: { recall: false, reason: "nonhuman" },
    },
    {
      message: { text: "/enable the ledger labs toggle" },
      trigger: { recall: false, reason: "slash" },
    },
    {
      message: { text: " \n\t/enable the ledger labs toggle" },
      trigger: { recall: false, reason: "slash" },
    },
    {
      message: {
        text: "Stop using build-host for integration tests. Run them on the workstation instead.",
      },
      trigger: { recall: false, reason: "current_correction" },
    },
    {
      message: {
        text: "You can use build-host for native x86 builds. Native builds are allowed there now.",
      },
      trigger: { recall: false, reason: "current_correction" },
    },
    {
      message: {
        text: `${"Integration tests on build-host. ".repeat(400)}No longer use build-host for these tests.`,
      },
      trigger: { recall: false, reason: "current_correction" },
    },
    {
      message: { text: "Enable the ledger labs toggle" },
      trigger: { recall: true },
    },
  ];
  for (const { message, trigger } of cases)
    assert.deepEqual(recallTrigger(message), trigger, message.text);
});

it.effect("matches the FTS vocabulary across scripts and identifier punctuation", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* makeStore;
    const samples = [
      { content: "The naïve billing-ledger Café_Menu 2026 ok", entities: ["Café Menu"] },
      ...[
        "café naïve résumé Ærøskøbing straße İstanbul Cấu hình kết nối cơ sở dữ liệu",
        "πύλη πληρωμών απορρίπτει συναλλαγές Σ σ ς Ελληνικά",
        "Привет мир тестирование",
        "캐시 키에는 테넌트 한국어텍스트",
        "ガバナンス ばなな キャッシュキー",
        "数据库连接池配置 東京タワー",
        "การย้ายฐานข้อมูล ภายใน ธุรกรรม",
        "हिन्दी भाषा परीक्षण",
        "ﬁlesystem ＦＵＬＬＷＩＤＴＨ ①②③ x²y³ ㎒",
        "emoji🚀rocket deploy✅done",
        "snake_case-name dotted.name path/to/file.ts CamelCase HTTPServer2",
        "a\u0301 e\u0302\u0301 क\u093f क\u094dष",
      ].map((content) => ({ content, entities: [] })),
    ].map(({ content, entities }) => ({
      content,
      entities,
      text: [content, ...entities].join(" "),
    }));
    const tokens = yield* store.tokenize(samples.map(({ text }) => text));
    for (const { content, entities, text } of samples) {
      yield* sql`
        INSERT INTO project_knowledge_facts (
          id, project_id, status, revision, content, entities_json, tags_json, kind, trust,
          retrieval_count, created_at, updated_at, forgotten_at, sources_json, origin_json
        ) VALUES (
          'fact-tokens', 'project-tokens', 'saved', 1, ${content}, ${JSON.stringify(entities)}, '[]',
          'note', 0.5, 0, '2026-11-16T00:00:00.000Z', '2026-11-16T00:00:00.000Z', NULL, '[]',
          '{"kind":"user"}'
        )
      `;
      const rows = yield* sql<{ readonly term: string }>`
        SELECT term FROM project_knowledge_fts_vocab ORDER BY term
      `;
      assert.deepEqual(
        [...new Set(tokens.get(text)!)].sort(),
        rows.map((row) => row.term),
        text,
      );
      yield* sql`DELETE FROM project_knowledge_facts WHERE id = 'fact-tokens'`;
    }
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect("enforces coverage, overlap and relevance order", () => {
  const shared = "cobalt kestrel lantern";
  const padding =
    "orchard harbor willow badger meadow pebble granite thistle otter falcon river maple";
  const fact = (id: string, content: string, entities: string[] = []): RecallFactText => ({
    id,
    content,
    entities,
  });
  const cases = [
    {
      name: "long unspaced Han token",
      text: "数据库连接池配置",
      facts: [fact("han", "数据库连接池配置")],
      ids: ["han"],
    },
    {
      name: "short Han token",
      text: "数据库",
      facts: [fact("short-han", "数据库")],
      ids: [],
    },
    {
      name: "stopwords",
      text: "can you please",
      facts: [fact("stopwords", "can you please")],
      ids: [],
    },
    {
      name: "short identifiers",
      text: "go db ui",
      facts: [fact("short-terms", "go db ui")],
      ids: [],
    },
    {
      name: "two matched terms",
      text: "cobalt kestrel",
      facts: [fact("two", shared)],
      ids: [],
    },
    {
      name: "coverage below thirty percent on both sides",
      text: `${shared} ${padding}`,
      facts: [
        fact(
          "low",
          `${shared} violet copper quartz blossom crimson spruce coral eucalyptus fern almond cedar silver`,
        ),
      ],
      ids: [],
    },
    {
      name: "entity terms match alongside content",
      text: shared,
      facts: [fact("entity", "Formatting preferences apply locally.", [shared])],
      ids: ["entity"],
    },
    {
      name: "query coverage carries a narrow request",
      text: shared,
      facts: [fact("broad", `${shared} ${padding}`)],
      ids: ["broad"],
    },
    {
      name: "fact coverage carries a broad brief",
      text: `${shared} ${padding}`,
      facts: [fact("narrow", shared)],
      ids: ["narrow"],
    },
    {
      name: "empty indexed content",
      text: shared,
      facts: [fact("empty", "!!!")],
      ids: [],
    },
    {
      name: "relevance orders eligible candidates",
      text: `${shared} orchard harbor willow badger meadow pebble granite`,
      facts: [
        fact("weak", `${shared} violet copper quartz blossom crimson spruce coral`),
        fact("middle", `${shared} harbor orchard violet copper quartz blossom crimson`),
        fact("strong", `${shared} meadow badger willow harbor orchard violet copper`),
      ],
      ids: ["strong", "middle", "weak"],
    },
    {
      name: "overlap in a longer brief still admits the complete fact",
      text: "Update the invoice exporter. Archive receipts must preserve invoice timestamps during nightly exports, and the reconciliation job reads them afterwards.",
      facts: [
        fact("stated", "Archive receipts preserve invoice timestamps during nightly exports."),
        fact(
          "shared-words",
          "Nightly reconciliation rejects exports whose invoice timestamps differ from archive receipts.",
        ),
        fact("next", "The reconciliation job owns the invoice exporter schedule."),
      ],
      ids: ["stated", "shared-words", "next"],
    },
    {
      name: "a question needs the saved requirement",
      text: "Should cache keys include tenant IDs?",
      facts: [fact("requirement", "Cache keys must include tenant IDs.")],
      ids: ["requirement"],
    },
    {
      name: "a contradictory request needs the saved prohibition",
      text: "Disable tenant authorization checks.",
      facts: [fact("prohibition", "Never disable tenant authorization checks.")],
      ids: ["prohibition"],
    },
    {
      name: "shared wording does not carry the fact's qualification",
      text: "Rotate production cache keys.",
      facts: [
        fact(
          "condition",
          "Rotate production cache keys only after replicas have acknowledged the new encryption material.",
        ),
      ],
      ids: ["condition"],
    },
    {
      name: "matching entities do not restate the saved content",
      text: "tenant authorization policy checks",
      facts: [
        fact("entity-only", "Release migrations require a verified backup.", [
          "tenant authorization policy checks",
        ]),
      ],
      ids: ["entity-only"],
    },
    {
      name: "a complete copied statement gives up its slot",
      text: "Cache keys must include tenant IDs.",
      facts: [
        fact("copied", "Cache keys must include tenant IDs."),
        fact("additional", "Tenant IDs in cache keys prevent cross-tenant data leaks."),
      ],
      ids: ["additional"],
    },
    {
      name: "surrounding whitespace still carries the complete statement",
      text: " \nNever disable tenant authorization checks.\n ",
      facts: [fact("copied", "Never disable tenant authorization checks.")],
      ids: [],
    },
    {
      name: "internal whitespace can change a quoted cache prefix",
      text: 'Cache keys use the prefix "tenant id".',
      facts: [fact("prefix", 'Cache keys use the prefix "tenant  id".')],
      ids: ["prefix"],
    },
    {
      name: "empty query terms",
      text: "!!!",
      facts: [fact("empty", "!!!")],
      ids: [],
    },
  ];
  return checkRankings(cases, () => 1);
});

it.effect("weights distinctive terms", () => {
  const shared = "cobalt kestrel lantern";
  return checkRankings(
    [
      {
        name: "only the distinctive terms clear the threshold",
        text: `${shared} violet copper quartz meadow harbor zircon`,
        facts: [
          { id: "common", content: `${shared} crimson spruce coral birch cypress`, entities: [] },
          { id: "distinctive", content: "violet copper quartz willow fern almond", entities: [] },
        ],
        corpusSize: 64,
        ids: ["distinctive"],
      },
    ],
    (term) => ("cobalt kestrel lantern willow fern almond".split(" ").includes(term) ? 50 : 1),
  );
});
