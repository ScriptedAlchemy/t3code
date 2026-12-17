// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- CDP identities and deadlines belong to the native Promise boundary.
import { BrowserCredentialError, type BrowserCredentialReceipt } from "@t3tools/contracts";
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type { CDPSession } from "playwright-core";

import type { CapturedCredentialTarget } from "./BrowserCredentialTargets.ts";

type NativeIdentity = Omit<
  CapturedCredentialTarget["identity"],
  "frameId" | "documentId" | "fieldId" | "origin" | "formActionOrigin" | "fieldName" | "fieldType"
>;

interface Input {
  readonly cdp: CDPSession;
  readonly selector: string;
  readonly identity: NativeIdentity;
  readonly isCurrent: () => boolean;
  readonly enqueue: <A>(operation: () => Promise<A>) => Promise<A>;
  readonly onInvalidation: (listener: () => void) => () => void;
  readonly deliver?: (
    objectId: string,
    value: string,
    isCurrent: () => boolean,
    signal: AbortSignal,
  ) => Promise<BrowserCredentialReceipt["outcome"]>;
}

const Metadata = Schema.Struct({
  origin: Schema.String,
  formActionOrigin: Schema.String,
  fieldName: Schema.String,
  fieldType: Schema.Literals(["password", "text", "email"]),
});
const decodeMetadata = Schema.decodeUnknownSync(Metadata);
const stale = () => new BrowserCredentialError({ reason: "stale" });
const unsupported = () => new BrowserCredentialError({ reason: "unsupported" });
const COMMAND_BUDGET_MS = 10_000;

/** A timeout abandons this attempt; it never retries a native command. */
function bounded<A>(work: Promise<A>, deadline: number, signal?: AbortSignal): Promise<A> {
  return new Promise((resolve, reject) => {
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      settle();
    };
    const abort = () => finish(() => reject(stale()));
    const timer = setTimeout(abort, Math.max(0, deadline - performance.now()));
    signal?.addEventListener("abort", abort, { once: true });
    work.then(
      (value) => finish(() => resolve(value)),
      () => finish(() => reject(stale())),
    );
    if (signal?.aborted) abort();
  });
}

// The isolated-world closure retains the exact element and form. Native accessors avoid
// page-owned setters, and no input, key, blur or submit event is dispatched.
const bindField = `function (notifyName) {
  const field = this;
  const inputGet = (name) => Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, name).get.call(field);
  const formGet = (form, name) => Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, name).get.call(form);
  const contains = (node, target) => node === target || Node.prototype.contains.call(node, target);
  let invalid = false;
  const invalidate = () => {
    if (invalid) return;
    invalid = true;
    globalThis[notifyName]("invalid");
  };
  let used = false;
  let observer;
  const read = () => {
    if (!(field instanceof HTMLInputElement) || !field.isConnected || field.ownerDocument !== document ||
        inputGet('disabled') || inputGet('readOnly') || Element.prototype.matches.call(field, ':disabled')) return null;
    const type = inputGet('type');
    if (!['password', 'text', 'email'].includes(type)) return null;
    if (!Array.from(Element.prototype.getClientRects.call(field)).some((rect) => rect.width > 0 && rect.height > 0)) return null;
    const style = getComputedStyle(field);
    if (style.visibility !== 'visible' || style.display === 'none' || style.opacity === '0') return null;
    // Only fill values the browser paints as dots and the snapshot reader masks.
    const mask = style.getPropertyValue('-webkit-text-security');
    if (!['disc', 'circle', 'square'].includes(mask)) return null;
    const url = new URL(location.href);
    if (!['https:', 'http:'].includes(url.protocol)) return null;
    const form = inputGet('form');
    const action = new URL(form === null ? location.href : formGet(form, 'action'), location.href);
    if (action.origin !== url.origin || action.username || action.password) return null;
    const attr = (name) => Element.prototype.getAttribute.call(field, name);
    const fieldName = (attr('aria-label') || attr('name') || attr('id') || type).trim().slice(0, 256);
    if (!fieldName) return null;
    return { origin: url.origin, formActionOrigin: action.origin, fieldType: type, fieldName,
      url: url.href, action: action.href, form };
  };
  const initial = read();
  if (initial === null) return null;
  const isBase = (node) => node.nodeType === 1 &&
    (node.nodeName === 'BASE' || Element.prototype.querySelector.call(node, 'base') !== null);
  const mutations = (records) => {
    for (const record of records) {
      if (record.type === 'attributes') {
        if (record.target === field || record.target === initial.form || record.target.nodeName === 'BASE' ||
            (record.attributeName === 'disabled' && contains(record.target, field))) invalidate();
      } else {
        for (const node of record.removedNodes) {
          if (contains(node, field) || (initial.form !== null && contains(node, initial.form)) || isBase(node)) invalidate();
        }
        for (const node of record.addedNodes) if (isBase(node)) invalidate();
      }
    }
  };
  observer = new MutationObserver(mutations);
  observer.observe(document, { subtree: true, childList: true, attributes: true,
    attributeFilter: ['action', 'formaction', 'form', 'id', 'name', 'type', 'disabled', 'readonly', 'aria-label', 'href'] });
  const inspect = () => {
    mutations(observer.takeRecords());
    const current = invalid ? null : read();
    if (current === null || current.url !== initial.url || current.action !== initial.action ||
        current.form !== initial.form || current.fieldType !== initial.fieldType || current.fieldName !== initial.fieldName) {
      invalidate();
      return null;
    }
    return { origin: current.origin, formActionOrigin: current.formActionOrigin,
      fieldName: current.fieldName, fieldType: current.fieldType };
  };
  return Object.freeze({
    inspect,
    fill(value, deadline) {
      if (used || (deadline !== undefined && Date.now() >= deadline) || inspect() === null) return false;
      used = true;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, value);
      return true;
    },
    close() { invalid = true; observer.disconnect(); },
  });
}`;

export const capture = Effect.fn("ServerBrowserCredentialTarget.capture")(function* (
  input: Input,
): Effect.fn.Return<CapturedCredentialTarget, BrowserCredentialError, Scope.Scope> {
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const { cdp } = input;
  let open = true;
  let epoch = 0;
  let contextId: number | undefined;
  let bindingObjectId: string | undefined;
  const objects = new Set<string>();
  const bindingName = "__t3_credential_" + NodeCrypto.randomUUID().replaceAll("-", "");
  let armed = false;
  let notifyInvalidated: (() => void) | undefined;
  const invalidated = new Promise<void>((resolve) => {
    notifyInvalidated = resolve;
  });
  const changed = () => {
    epoch++;
    if (armed) notifyInvalidated?.();
  };
  const onBinding = (event: { readonly name: string; readonly executionContextId: number }) => {
    if (event.name === bindingName && event.executionContextId === contextId) changed();
  };
  const unsubscribe = input.onInvalidation(changed);
  const contextDestroyed = (event: { readonly executionContextId: number }) => {
    if (event.executionContextId === contextId) changed();
  };
  cdp.on("Page.frameNavigated", changed);
  cdp.on("Page.navigatedWithinDocument", changed);
  cdp.on("Page.frameDetached", changed);
  cdp.on("Runtime.executionContextsCleared", changed);
  cdp.on("Runtime.executionContextDestroyed", contextDestroyed);
  cdp.on("Runtime.bindingCalled", onBinding);
  const disposeObject = async (objectId: string, binding: boolean) => {
    const deadline = performance.now() + 1_000;
    if (binding)
      await bounded(
        cdp.send("Runtime.callFunctionOn", {
          objectId,
          functionDeclaration: "function () { this.close(); }",
          silent: true,
        }),
        deadline,
      ).catch(() => undefined);
    await bounded(cdp.send("Runtime.releaseObject", { objectId }), deadline).catch(() => undefined);
  };
  const close = Effect.gen(function* () {
    if (!open) return;
    open = false;
    notifyInvalidated?.();
    unsubscribe();
    cdp.off("Page.frameNavigated", changed);
    cdp.off("Page.navigatedWithinDocument", changed);
    cdp.off("Page.frameDetached", changed);
    cdp.off("Runtime.executionContextsCleared", changed);
    cdp.off("Runtime.executionContextDestroyed", contextDestroyed);
    cdp.off("Runtime.bindingCalled", onBinding);
    yield* Effect.forEach(
      [...objects],
      (objectId) => Effect.promise(() => disposeObject(objectId, objectId === bindingObjectId)),
      { concurrency: 4, discard: true },
    );
    objects.clear();
    yield* Effect.promise(() =>
      bounded(
        cdp.send("Runtime.removeBinding", { name: bindingName }),
        performance.now() + 1_000,
      ).catch(() => undefined),
    );
  });
  yield* Effect.addFinalizer(() => close);
  const retain = (objectId: string, binding = false) => {
    if (binding) bindingObjectId = objectId;
    objects.add(objectId);
    if (!open) void disposeObject(objectId, binding);
    return objectId;
  };
  const guard = (signal?: AbortSignal) => {
    if (!open || signal?.aborted || !input.isCurrent()) throw stale();
  };
  const native = yield* Effect.tryPromise({
    try: (signal) =>
      input.enqueue(async () => {
        guard(signal);
        const deadline = performance.now() + COMMAND_BUDGET_MS;
        await bounded(cdp.send("Page.enable"), deadline, signal);
        await bounded(cdp.send("Runtime.enable"), deadline, signal);
        const generation = epoch;
        const before = (await bounded(cdp.send("Page.getFrameTree"), deadline, signal)).frameTree
          .frame;
        if (!before.id || !before.loaderId) throw unsupported();
        const document = await bounded(cdp.send("DOM.getDocument", { depth: 0 }), deadline, signal);
        const found = await bounded(
          cdp.send("DOM.querySelectorAll", {
            nodeId: document.root.nodeId,
            selector: input.selector,
          }),
          deadline,
          signal,
        );
        if (found.nodeIds.length !== 1) throw unsupported();
        const node = await bounded(
          cdp.send("DOM.describeNode", { nodeId: found.nodeIds[0]! }),
          deadline,
          signal,
        );
        if (node.node.nodeName !== "INPUT") throw unsupported();
        const world = await bounded(
          cdp.send("Page.createIsolatedWorld", {
            frameId: before.id,
            worldName: "t3-credential-use",
            grantUniveralAccess: false,
          }),
          deadline,
          signal,
        );
        contextId = world.executionContextId;
        await bounded(
          cdp.send("Runtime.addBinding", { name: bindingName, executionContextId: contextId }),
          deadline,
          signal,
        );
        const resolved = await bounded(
          cdp
            .send("DOM.resolveNode", {
              backendNodeId: node.node.backendNodeId,
              executionContextId: world.executionContextId,
            })
            .then((result) => {
              if (result.object.objectId !== undefined) retain(result.object.objectId);
              return result;
            }),
          deadline,
          signal,
        );
        const objectId = resolved.object.objectId;
        if (objectId === undefined) throw unsupported();
        guard(signal);
        const bound = await bounded(
          cdp
            .send("Runtime.callFunctionOn", {
              objectId,
              functionDeclaration: bindField,
              arguments: [{ value: bindingName }],
              returnByValue: false,
              silent: true,
            })
            .then((result) => {
              if (result.result.objectId !== undefined) retain(result.result.objectId, true);
              return result;
            }),
          deadline,
          signal,
        );
        if (bound.exceptionDetails !== undefined || bound.result.objectId === undefined)
          throw unsupported();
        const binding = bound.result.objectId;
        const inspected = await bounded(
          cdp.send("Runtime.callFunctionOn", {
            objectId: binding,
            functionDeclaration: "function () { return this.inspect(); }",
            returnByValue: true,
            silent: true,
          }),
          deadline,
          signal,
        );
        if (inspected.exceptionDetails !== undefined) throw unsupported();
        const metadata = decodeMetadata(inspected.result.value);
        const after = (await bounded(cdp.send("Page.getFrameTree"), deadline, signal)).frameTree
          .frame;
        guard(signal);
        if (epoch !== generation || after.id !== before.id || after.loaderId !== before.loaderId)
          throw stale();
        armed = true;
        return {
          generation,
          binding,
          identity: Object.freeze({
            ...input.identity,
            frameId: before.id,
            documentId: before.loaderId,
            fieldId: String(node.node.backendNodeId),
            ...metadata,
          }),
        };
      }),
    catch: () => unsupported(),
  }).pipe(Effect.onError(() => close));
  let used = false;
  const validate = Effect.tryPromise({
    try: async (signal) => {
      guard(signal);
      if (epoch !== native.generation) throw stale();
      const deadline = performance.now() + COMMAND_BUDGET_MS;
      const frame = (await bounded(cdp.send("Page.getFrameTree"), deadline, signal)).frameTree
        .frame;
      if (frame.id !== native.identity.frameId || frame.loaderId !== native.identity.documentId)
        throw stale();
      const inspected = await bounded(
        cdp.send("Runtime.callFunctionOn", {
          objectId: native.binding,
          functionDeclaration: "function () { return this.inspect(); }",
          returnByValue: true,
          silent: true,
        }),
        deadline,
        signal,
      );
      guard(signal);
      if (epoch !== native.generation || inspected.exceptionDetails !== undefined) throw stale();
      const current = decodeMetadata(inspected.result.value);
      if (
        current.origin !== native.identity.origin ||
        current.formActionOrigin !== native.identity.formActionOrigin ||
        current.fieldType !== native.identity.fieldType ||
        current.fieldName !== native.identity.fieldName
      )
        throw stale();
    },
    catch: () => stale(),
  });
  return {
    identity: native.identity,
    validate,
    awaitInvalidation: Effect.promise(() => invalidated),
    close,
    fill: (value, approvalValid) =>
      Effect.tryPromise({
        try: (signal) =>
          input.enqueue(async () => {
            guard(signal);
            if (used) throw new BrowserCredentialError({ reason: "already_used" });
            await runPromise(approvalValid, { signal });
            await runPromise(validate, { signal });
            guard(signal);
            if (epoch !== native.generation) throw stale();
            used = true;
            try {
              if (input.deliver)
                return await input.deliver(
                  native.binding,
                  value,
                  () => open && !signal.aborted && input.isCurrent() && epoch === native.generation,
                  signal,
                );
              const result = await bounded(
                cdp.send("Runtime.callFunctionOn", {
                  objectId: native.binding,
                  functionDeclaration: "function (value) { return this.fill(value); }",
                  arguments: [{ value }],
                  returnByValue: true,
                  silent: true,
                }),
                performance.now() + COMMAND_BUDGET_MS,
                signal,
              );
              if (result.exceptionDetails !== undefined) return "uncertain" as const;
              return result.result.value === true ? ("filled" as const) : ("refused" as const);
            } catch {
              return "uncertain" as const;
            }
          }),
        catch: () => stale(),
      }),
  };
});
