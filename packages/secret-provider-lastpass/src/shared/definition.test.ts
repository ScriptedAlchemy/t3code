import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { decodeLastPassHostPolicy } from "../server/policy.ts";
import { definition, LastPassConfig, parseLastPassReference } from "./definition.ts";

const isConfig = Schema.is(LastPassConfig);
const hostPolicy = {
  binary: "/opt/lastpass/lpass",
  version: "1.6.2",
  profiles: { work: "/var/lib/lastpass/work" },
};

describe("LastPass configuration boundaries", () => {
  it("accepts exact numeric item references and rejects names, options and trailing data", () => {
    for (const field of ["password", "username", "note"]) {
      const reference = `lastpass://123456789/${field}`;
      assert.isTrue(definition.isReference(reference));
      assert.deepStrictEqual(parseLastPassReference(reference), { id: "123456789", field });
    }
    for (const reference of [
      "lastpass://name/password",
      "lastpass://0/password",
      "lastpass://001/password",
      "lastpass://-123/password",
      "lastpass://123/custom-field",
      "lastpass://123/password?account=other",
      "lastpass://123/password\n",
      "lastpass://123/password\r\n",
      "lastpass://123/password/extra",
      "lastpass://123/password\u0000",
    ]) {
      assert.isFalse(definition.isReference(reference), reference);
    }
  });

  it("allows only an explicit account and host profile alias", () => {
    assert.isTrue(isConfig({ account: "fixture@example.test", profile: "work" }));
    for (const config of [
      { account: "fixture@example.test\n", profile: "work" },
      { account: "fixture@example.test", profile: "work\n" },
      { account: "fixture@example.test", profile: "/tmp/profile" },
      { account: "", profile: "work" },
      { account: "fixture@example.test", profile: "../work" },
    ]) {
      assert.isFalse(isConfig(config));
    }
  });

  it("requires absolute host paths and an exact version above the compatibility floor", () => {
    assert.deepStrictEqual(decodeLastPassHostPolicy(JSON.stringify(hostPolicy)), hostPolicy);
    for (const policy of [
      { ...hostPolicy, version: "1.6.1" },
      { ...hostPolicy, version: "1.6.2\n" },
      { ...hostPolicy, binary: "lpass" },
      { ...hostPolicy, binary: "/opt/lpass\n" },
      { ...hostPolicy, profiles: { work: "relative-profile" } },
      { ...hostPolicy, profiles: { "work\n": "/tmp/profile" } },
      {
        ...hostPolicy,
        profiles: Object.fromEntries(
          Array.from({ length: 65 }, (_, index) => ["profile" + index, "/tmp/profile"]),
        ),
      },
    ]) {
      assert.isUndefined(decodeLastPassHostPolicy(JSON.stringify(policy)));
    }
    assert.isUndefined(decodeLastPassHostPolicy(undefined));
    assert.isUndefined(decodeLastPassHostPolicy("invalid json"));
  });
});
