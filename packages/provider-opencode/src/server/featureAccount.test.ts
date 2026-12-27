import * as NodeAssert from "node:assert/strict";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "effect-rstest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Redacted from "effect/Redacted";

import { readFeatureAccount } from "./featureAccount.ts";

const savedKey = { type: "key", key: "selected-key" };
const selected = { integrationId: "opencode", credentialId: "cred_selected" };

interface Case {
  readonly name: string;
  readonly value?: unknown;
  readonly active?: number | null;
  readonly otherActive?: number;
  readonly request?: Partial<typeof selected>;
  readonly environment?: NodeJS.ProcessEnv;
  readonly external?: boolean;
  readonly expected?: string;
}

const cases: ReadonlyArray<Case> = [
  { name: "saved key", expected: "selected-key" },
  {
    name: "public Console key",
    value: { ...savedKey, metadata: { server: "https://opencode.ai/console" } },
    expected: "selected-key",
  },
  {
    name: "selected database",
    environment: { OPENCODE_DB: "selected.db" },
    expected: "database-key",
  },
  { name: "external server", external: true },
  { name: "unknown credential", request: { credentialId: "cred_missing" } },
  { name: "inactive sibling", request: { credentialId: "cred_other" } },
  { name: "credential of another integration", request: { integrationId: "anthropic" } },
  { name: "inactive credential", active: 0 },
  { name: "credential without an active flag", active: null },
  { name: "two active credentials", otherActive: 1 },
  {
    name: "OAuth",
    value: { type: "oauth", methodID: "device", access: "a", refresh: "r", expires: 0 },
  },
  { name: "external credential", value: { type: "external", methodID: "aws" } },
  { name: "organization", value: { ...savedKey, metadata: { orgID: "org" } } },
  {
    name: "self-hosted Console",
    value: { ...savedKey, metadata: { server: "https://console.example" } },
  },
  { name: "configured key", value: { ...savedKey, configuration: { region: "eu" } } },
  { name: "blank key", value: { type: "key", key: " " } },
  { name: "malformed value", value: "not an object" },
  { name: "inline auth", environment: { OPENCODE_AUTH_CONTENT: "{}" } },
  { name: "in-memory database", environment: { OPENCODE_DB: ":memory:" } },
  { name: "missing database", environment: { OPENCODE_DB: "missing.db" } },
  { name: "database without credentials", environment: { OPENCODE_DB: "empty.db" } },
  { name: "relative data home", environment: { XDG_DATA_HOME: "relative" } },
];

it.effect.each(cases)("reads only the exact selected key: $name", (testCase) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dataHome = yield* fs.makeTempDirectoryScoped();
    yield* fs.makeDirectory(`${dataHome}/opencode`);
    const writeDatabase = (file: string, value: unknown) => {
      const database = new NodeSqlite.DatabaseSync(`${dataHome}/opencode/${file}`);
      database.exec(
        "CREATE TABLE credential (id text PRIMARY KEY, integration_id text, value text, active integer)",
      );
      const insert = database.prepare("INSERT INTO credential VALUES (?, ?, ?, ?)");
      const other = JSON.stringify({ type: "key", key: "other-key" });
      const active = testCase.active === undefined ? 1 : testCase.active;
      insert.run("cred_selected", "opencode", JSON.stringify(value), active);
      insert.run("cred_other", "opencode", other, testCase.otherActive ?? 0);
      insert.run("cred_anthropic", "anthropic", other, 1);
      database.close();
    };
    writeDatabase("opencode.db", testCase.value ?? savedKey);
    writeDatabase("selected.db", { type: "key", key: "database-key" });
    new NodeSqlite.DatabaseSync(`${dataHome}/opencode/empty.db`).close();

    const account = yield* readFeatureAccount({
      connection: {
        external: testCase.external ?? false,
        environment: { XDG_DATA_HOME: dataHome, ...testCase.environment },
      },
      ...selected,
      ...testCase.request,
    });

    NodeAssert.equal(account && Redacted.value(account), testCase.expected);
    if (account) NodeAssert.ok(!String(account).includes(testCase.expected!));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
