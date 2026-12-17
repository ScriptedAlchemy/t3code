#!/usr/bin/env node
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { EnvironmentId, ProviderInstanceId, SecretRef, ThreadId } from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { chromium, type CDPSession } from "playwright-core";

import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as Targets from "../src/preview/BrowserCredentialTargets.ts";
import * as NativeTarget from "../src/preview/ServerBrowserCredentialTarget.ts";

class CredentialProofError extends Schema.TaggedError<CredentialProofError>()(
  "CredentialProofError",
  {
    cause: Schema.Defect(),
  },
) {}
const native = <A>(work: () => Promise<A>) =>
  Effect.tryPromise({
    try: work,
    catch: (cause) => new CredentialProofError({ cause }),
  });
const environmentId = EnvironmentId.make("credential-proof-environment");
const caller = {
  environmentId,
  thread: {
    threadId: ThreadId.make("credential-proof-thread"),
    providerSessionId: "credential-proof-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
};
const secretRef = SecretRef.make("secret-ref:0123456789abcdef0123456789abcdef");
const html = `<!doctype html><meta charset="utf-8"><title>Credential fixture</title>
  <form action="/login"><label>Password<input id="password" type="password" name="password"></label><button>Sign in</button></form>
  <iframe id="frame" srcdoc="<input id='password' type='password'>"></iframe>
  <script>globalThis.submits = 0; globalThis.changes = 0;
    document.querySelector('form').addEventListener('submit', e => { e.preventDefault(); globalThis.submits++; });
    document.querySelector('input').addEventListener('input', () => globalThis.changes++);
  </script>`;

const proof = Effect.gen(function* () {
  const browser = yield* Effect.acquireRelease(
    native(() => chromium.launch({ headless: true })),
    (browser) => Effect.promise(() => browser.close()),
  );
  const page = yield* native(() => browser.newPage());
  yield* native(() =>
    page.route("https://credential.example.test/**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "text/html",
        body: html,
      }),
    ),
  );
  const cdp = yield* native(() => page.context().newCDPSession(page));
  let current = true;
  let loseReply = false;
  let nativeFills = 0;
  let reads = 0;
  const listeners = new Set<() => void>();
  // Drop the response only after Chromium accepted the input, reproducing an ambiguous transport.
  const observedCdp = new Proxy(cdp, {
    get(target, property) {
      if (property === "send")
        return async (method: string, params: unknown) => {
          const fills =
            method === "Runtime.callFunctionOn" &&
            (params as { functionDeclaration?: string } | undefined)?.functionDeclaration ===
              "function (value) { return this.fill(value); }";
          if (fills) nativeFills++;
          const result = await (
            target.send as (method: string, params: unknown) => Promise<unknown>
          )(method, params);
          if (fills && loseReply) throw new Error("Synthetic lost native response");
          return result;
        };
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as CDPSession;
  const targets = yield* Targets.BrowserCredentialTargets;
  yield* targets.register({
    id: "server-browser",
    capture: (_caller, input) =>
      NativeTarget.capture({
        cdp: observedCdp,
        selector: input.selector,
        identity: {
          adapterId: "server-browser",
          executionHostId: "credential-proof-host",
          browserSessionId: "native-session",
          sessionGeneration: 1,
          profileId: "isolated",
          tabId: input.tabId,
          tabIncarnation: "native-tab",
        },
        isCurrent: () => current,
        enqueue: (operation) => operation(),
        onInvalidation: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      }),
  });
  const prepare = Effect.gen(function* () {
    current = true;
    loseReply = false;
    yield* native(() => page.goto("https://credential.example.test/login"));
    const binding = yield* targets.prepare(caller, { tabId: "tab", selector: "#password" });
    yield* targets.bindRequest(caller, binding.useId, binding.useId);
    return binding;
  });
  const fill = (useId: string) =>
    // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- This fills a browser credential field.
    targets.fill(caller, { useId, secretRef }, (_binding, sink) =>
      Effect.sync(() => {
        reads++;
      }).pipe(Effect.andThen(sink("synthetic-password", Effect.void))),
    );

  const first = yield* prepare;
  NodeAssert.equal((yield* fill(first.useId)).outcome, "filled");
  NodeAssert.equal(
    yield* native(() => page.locator("#password").inputValue()),
    "synthetic-password",
  );
  NodeAssert.deepEqual(yield* native(() => page.evaluate("({ submits, changes })")), {
    submits: 0,
    changes: 0,
  });
  NodeAssert.equal((yield* fill(first.useId)).replayed, true);
  NodeAssert.equal(nativeFills, 1);

  const mutations: ReadonlyArray<readonly [string, () => Promise<unknown>]> = [
    [
      "node replacement",
      () =>
        page.evaluate(
          "document.querySelector('#password').outerHTML = '<input id=\"password\" type=\"password\">'",
        ),
    ],
    ["same-origin reload", () => page.reload()],
    ["same-document navigation", () => page.evaluate("history.pushState({}, '', '/different')")],
    [
      "form destination change",
      () =>
        page.evaluate("document.querySelector('form').action = 'https://other.example.test/login'"),
    ],
  ];
  for (const [name, mutate] of mutations) {
    const binding = yield* prepare;
    const beforeReads = reads;
    yield* native(mutate);
    const failure = yield* fill(binding.useId).pipe(Effect.flip);
    NodeAssert.equal(failure.reason, "stale", name);
    NodeAssert.equal(reads, beforeReads, `${name} read the credential`);
    NodeAssert.equal((yield* fill(binding.useId)).outcome, "refused");
  }

  const controlled = yield* prepare;
  current = false;
  for (const listener of listeners) listener();
  NodeAssert.equal((yield* fill(controlled.useId).pipe(Effect.flip)).reason, "stale");

  const ambiguous = yield* prepare;
  const beforeFills = nativeFills;
  loseReply = true;
  NodeAssert.equal((yield* fill(ambiguous.useId)).outcome, "uncertain");
  NodeAssert.equal(
    yield* native(() => page.locator("#password").inputValue()),
    "synthetic-password",
  );
  NodeAssert.deepEqual(yield* fill(ambiguous.useId), {
    useId: ambiguous.useId,
    outcome: "uncertain",
    replayed: true,
  });
  NodeAssert.equal(nativeFills, beforeFills + 1);

  yield* prepare;
  NodeAssert.equal(
    (yield* targets.prepare(caller, { tabId: "tab", selector: "#frame" }).pipe(Effect.flip)).reason,
    "unsupported",
  );
  yield* Console.log(
    "Browser credential proof passed: exact native field, no submit, reload/route/form/node/control invalidation, iframe refusal, and no replay after lost reply.",
  );
}).pipe(
  Effect.scoped,
  Effect.provide(
    Targets.layer.pipe(
      Layer.provide(
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
      Layer.provide(NodeCrypto.layer),
    ),
  ),
);

NodeRuntime.runMain(proof);
