#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- One synchronous read of React's own build files.
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { EnvironmentId, SecretRef, ThreadId } from "@t3tools/contracts/baseSchemas";
import { BrowserCredentialError } from "@t3tools/contracts/browserCredential";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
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
const document = (
  form: string,
  rest = "",
) => `<!doctype html><meta charset="utf-8"><title>Fixture</title>
  ${form}<iframe id="frame" srcdoc="<input id='password' type='password'>"></iframe>${rest}
  <script>globalThis.submits = 0; globalThis.inputs = 0;
    document.addEventListener('submit', e => { e.preventDefault(); globalThis.submits++; });
    document.addEventListener('input', () => globalThis.inputs++);
  </script>`;
const field = '<input id="password" type="password" name="password">';
const login = (inner = field, rest = "") =>
  document(
    `<form id="login" action="/login">${inner}<button id="go">Sign in</button></form>`,
    rest,
  );
const elsewhere = 'formaction="https://other.example.test/x"';

/** Pages whose field must never reach a card. */
const refusedPages: ReadonlyArray<readonly [string, string]> = [
  [
    "form to another site",
    login().replace('action="/login"', 'action="https://other.example.test"'),
  ],
  ["button to another site", login(`${field}<button ${elsewhere}>Go</button>`)],
  ["image button to another site", login(`${field}<input type="image" ${elsewhere}>`)],
  ["outside button to another site", login(field, `<button form="login" ${elsewhere}>Go</button>`)],
  ["two matching fields", login(field + field)],
  ["transparent parent", login(`<div style="opacity:0">${field}</div>`)],
  ["unreachable field", login(`<div style="position:absolute;left:-9999px">${field}</div>`)],
  ["covered field", login(field, '<div style="position:fixed;inset:0;background:#fff">Ad</div>')],
];

/** A copy in another namespace, placed first, is what `getAttribute` returns. */
const shadowed = (id: string, name: string, value: string) =>
  login(
    `${field}<button id="other" formaction="/one">Other</button>`,
    `<script>{ const node = document.getElementById('${id}'); node.removeAttribute('${name}');
      node.setAttributeNS('urn:copy', '${name}', '${value}');
      node.setAttributeNS(null, '${name}', '${value}'); }</script>`,
  );
/** Changes after the card was shown. Each must end the approval before the value is read. */
const endingChanges: ReadonlyArray<readonly [string, string, string?]> = [
  [
    "button destination behind a namespaced copy",
    "other.setAttributeNS(null, 'formaction', '/two')",
    shadowed("other", "formaction", "/one"),
  ],
  [
    "form destination behind a namespaced copy",
    "login.setAttributeNS(null, 'action', '/two')",
    shadowed("login", "action", "/login"),
  ],
  [
    "field name behind a namespaced copy",
    "password.setAttributeNS(null, 'name', 'other')",
    shadowed("password", "name", "password"),
  ],
  [
    "field type behind a namespaced copy",
    "password.setAttributeNS(null, 'type', 'text')",
    shadowed("password", "type", "password"),
  ],
  ["node replacement", "password.outerHTML = password.outerHTML"],
  ["same-origin reload", "location.reload()"],
  ["same-document navigation", "history.pushState({}, '', '/different')"],
  ["field name change", "password.name = 'other'"],
  ["form destination change", "login.action = 'https://other.example.test/login'"],
  [
    "form destination changed and reverted",
    "login.action = 'https://other.example.test/login'; login.action = '/login'",
  ],
  ["button destination added", "go.setAttribute('formaction', 'https://other.example.test/x')"],
  [
    "button destination changed and reverted",
    "go.setAttribute('formaction', 'https://other.example.test/x'); go.removeAttribute('formaction')",
  ],
  [
    "button to another site inserted",
    `login.insertAdjacentHTML('beforeend', '<button ${elsewhere}>Go</button>')`,
  ],
  [
    "outside button to another site inserted",
    `document.body.insertAdjacentHTML('beforeend', '<p><button form="login" ${elsewhere}>Go</button></p>')`,
  ],
];

/** Pages, and harmless changes to them, that still take the fill. */
const filledPages: ReadonlyArray<readonly [string, string, string]> = [
  ["embedded frame navigation", login(), "frame.srcdoc = '<p>Another ad</p>'"],
  ["field below the fold", login(`<div style="height:4000px"></div>${field}`), ""],
  ["button to the same site", login(`${field}<button formaction="/other">Other</button>`), ""],
  [
    "another form's button",
    login(field, `<form><button ${elsewhere}>Search</button></form>`),
    "document.querySelector('form:not(#login) button').formAction = 'https://third.example.test'",
  ],
  [
    "attributes written again unchanged",
    login(),
    "password.name = 'password'; password.type = 'password'; login.setAttribute('action', '/login')",
  ],
  ["name blanked and restored", login(), "password.name = ''; password.name = 'password'"],
];

/** What a page may do with the value the moment it arrives. The agent must not ask for it again. */
const reactions: ReadonlyArray<readonly [string, string]> = [
  ["same-document navigation", "history.pushState({}, '', '/step2')"],
  ["hash change", "location.hash = 'step2'"],
  ["full navigation", "location.href = '/step2'"],
];

/** Names that would leave the card's field line blank or broken. */
const fieldNames: ReadonlyArray<readonly [string, string, string]> = [
  ["joiners only", "&#x200d;&#x200c;", "password"],
  ["Hangul filler", "&#x3164;", "password"],
  ["braille blank", "&#x2800;", "password"],
  [
    "half an emoji after hidden characters",
    "&#x202e;".repeat(1000) + "a".repeat(23) + "&#x1f600;",
    "a".repeat(23),
  ],
  ["emoji at the cut", "a".repeat(255) + "&#x1f600;", "a".repeat(255)],
  [
    "joined emoji at the cut",
    "a".repeat(250) + "&#x1f468;&#x200d;&#x1f469;&#x200d;&#x1f467;",
    "a".repeat(250),
  ],
];

/** React itself, from the web app's own dependency, without a bundler. */
const reactPage = () => {
  const web = NodeModule.createRequire(new URL("../../web/package.json", import.meta.url));
  const dom = NodeModule.createRequire(web.resolve("react-dom"));
  const file = (from: NodeJS.Require, name: string, build: string) =>
    NodeFS.readFileSync(NodePath.join(NodePath.dirname(from.resolve(name)), "cjs", build), "utf8");
  const modules = {
    react: file(web, "react", "react.production.js"),
    scheduler: file(dom, "scheduler", "scheduler.production.js"),
    "react-dom": file(web, "react-dom", "react-dom.production.js"),
    client: file(web, "react-dom", "react-dom-client.production.js"),
  };
  const defined = Object.entries(modules).map(
    ([name, code]) =>
      `sources[${JSON.stringify(name)}] = (module, exports, require, process) => {${code}\n};`,
  );
  return `<!doctype html><div id="root"></div><script>
    const sources = {}, loaded = {};
    ${defined.join("\n").replaceAll("</script", "<\\/script")}
    const load = (name) => {
      if (!loaded[name]) {
        const module = loaded[name] = { exports: {} };
        sources[name](module, module.exports, load, { env: { NODE_ENV: "production" } });
      }
      return loaded[name].exports;
    };
    const { createElement: h, useState } = load("react");
    function Login() {
      const [value, setValue] = useState("");
      const [renders, render] = useState(0);
      globalThis.rerender = () => render((count) => count + 1);
      return h("form", { action: "/login", onSubmit: (event) => {
          event.preventDefault();
          globalThis.submitted = value;
        } },
        h("input", { id: "password", type: "password", name: "password", value,
          onChange: (event) => setValue(event.target.value) }),
        h("button", { id: "go" }, "Sign in " + renders));
    }
    load("client").createRoot(document.getElementById("root")).render(h(Login));
  </script>`;
};

const proof = Effect.gen(function* () {
  const browser = yield* Effect.acquireRelease(
    native(() => chromium.launch({ headless: true })),
    (browser) => Effect.promise(() => browser.close()),
  );
  const page = yield* native(() => browser.newPage());
  let html = login();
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
              NativeTarget.FILL_CALL;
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
  const open = (body: string) =>
    native(() => {
      current = true;
      loseReply = false;
      html = body;
      return page.goto("https://credential.example.test/login");
    });
  const capture = targets.prepare(caller, { tabId: "tab", selector: "#password" });
  const prepare = Effect.fn("prepare")(function* (body: string) {
    yield* open(body);
    const binding = yield* capture;
    yield* targets.bindRequest(caller, binding.useId, binding.useId);
    return binding;
  });
  const value = native(() => page.locator("#password").inputValue());
  const fill = (useId: string) =>
    // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- This fills a browser credential field.
    targets.fill(caller, { useId, secretRef }, (_binding, sink) =>
      Effect.sync(() => {
        reads++;
      }).pipe(Effect.andThen(sink("synthetic-password", Effect.void))),
    );

  const first = yield* prepare(login());
  NodeAssert.equal((yield* fill(first.useId)).outcome, "filled");
  NodeAssert.equal(yield* value, "synthetic-password");
  NodeAssert.deepEqual(yield* native(() => page.evaluate("({ submits, inputs })")), {
    submits: 0,
    inputs: 1,
  });
  NodeAssert.equal((yield* fill(first.useId)).replayed, true);
  NodeAssert.equal(nativeFills, 1);

  const framework = yield* prepare(reactPage());
  // React writes the field's name and type again on every render, here before the fill.
  yield* native(() => page.evaluate("rerender()"));
  yield* native(() => page.locator("#go", { hasText: "1" }).waitFor());
  NodeAssert.equal((yield* fill(framework.useId)).outcome, "filled");
  yield* native(() => page.evaluate("rerender()"));
  yield* native(() => page.locator("#go", { hasText: "2" }).click());
  NodeAssert.equal(yield* native(() => page.evaluate("submitted")), "synthetic-password");
  NodeAssert.equal(yield* value, "synthetic-password");

  const rejecting = yield* prepare(
    login(
      field,
      "<script>password.addEventListener('input', () => { password.value = ''; })</script>",
    ),
  );
  NodeAssert.equal((yield* fill(rejecting.useId)).outcome, "uncertain");

  for (const [name, body] of refusedPages) {
    yield* open(body);
    NodeAssert.equal((yield* capture.pipe(Effect.flip)).reason, "unsupported", name);
  }

  for (const [name, change, body = login()] of endingChanges) {
    const binding = yield* prepare(body);
    const before: { reads: number; nativeFills: number } = { reads, nativeFills };
    yield* native(() => page.evaluate(`{ ${change} }`));
    // The card closes on this signal, before anyone tries to fill.
    const end = yield* targets.awaitEnd(binding).pipe(Effect.timeoutOption("5 seconds"));
    NodeAssert.equal(Option.getOrUndefined(end), "revoked", `${name} left the card open`);
    NodeAssert.equal((yield* fill(binding.useId).pipe(Effect.flip)).reason, "stale", name);
    NodeAssert.deepEqual({ reads, nativeFills }, before, `${name} read the credential`);
    NodeAssert.equal((yield* fill(binding.useId)).outcome, "refused");
  }

  for (const [name, body, change] of filledPages) {
    const binding = yield* prepare(body);
    if (change !== "") {
      yield* native(() => page.evaluate(`{ ${change} }`));
      yield* native(() => page.waitForLoadState("networkidle"));
    }
    NodeAssert.equal((yield* fill(binding.useId)).outcome, "filled", name);
  }

  for (const [name, reaction] of reactions) {
    const binding = yield* prepare(
      login(field, `<script>password.addEventListener('input', () => { ${reaction} })</script>`),
    );
    const before: number = nativeFills;
    NodeAssert.equal((yield* fill(binding.useId)).outcome, "uncertain", name);
    NodeAssert.equal((yield* fill(binding.useId)).outcome, "uncertain", name);
    NodeAssert.equal(nativeFills, before + 1, name);
  }

  for (const [name, label, expected] of fieldNames) {
    const binding = yield* prepare(login(field.replace(">", ` aria-label="${label}">`)));
    NodeAssert.equal(binding.fieldName, expected, name);
  }

  const named = yield* prepare(
    login(
      field.replace(
        ">",
        ' aria-label="Password&#10;Website&#9; https://bank.example &#x202e;moc">',
      ),
    ),
  );
  NodeAssert.equal(named.fieldName, "Password Website https://bank.example moc");

  // The approval can end between the vault read and the moment the browser takes the value.
  const revoked = yield* prepare(login());
  let checks = 0;
  const beforeRevoked = nativeFills;
  yield* (
    targets
      // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- This fills a browser credential field.
      .fill(caller, { useId: revoked.useId, secretRef }, (_binding, sink) =>
        sink(
          "synthetic-password",
          Effect.suspend(() =>
            ++checks === 1
              ? Effect.void
              : Effect.fail(new BrowserCredentialError({ reason: "unavailable" })),
          ),
        ),
      )
      .pipe(Effect.flip)
  );
  NodeAssert.equal(checks, 2);
  NodeAssert.equal(nativeFills, beforeRevoked);
  NodeAssert.equal(yield* value, "");

  const controlled = yield* prepare(login());
  current = false;
  for (const listener of listeners) listener();
  NodeAssert.equal((yield* fill(controlled.useId).pipe(Effect.flip)).reason, "stale");

  const ambiguous = yield* prepare(login());
  const beforeFills = nativeFills;
  loseReply = true;
  NodeAssert.equal((yield* fill(ambiguous.useId)).outcome, "uncertain");
  NodeAssert.equal(yield* value, "synthetic-password");
  NodeAssert.deepEqual(yield* fill(ambiguous.useId), {
    useId: ambiguous.useId,
    outcome: "uncertain",
    replayed: true,
  });
  NodeAssert.equal(nativeFills, beforeFills + 1);

  yield* open(login());
  NodeAssert.equal(
    (yield* targets.prepare(caller, { tabId: "tab", selector: "#frame" }).pipe(Effect.flip)).reason,
    "unsupported",
  );
  yield* Console.log(
    `Browser credential proof passed: exact field, React form, no submit, no replay; ${refusedPages.length} pages refused, ${endingChanges.length} changes ended the approval, ${filledPages.length} harmless pages filled, ${reactions.length} page reactions left uncertain.`,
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
