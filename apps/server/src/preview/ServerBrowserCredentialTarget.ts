// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- CDP identities and deadlines belong to the native Promise boundary.
import {
  BrowserCredentialError,
  BrowserCredentialReceipt,
} from "@t3tools/contracts/browserCredential";
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type { CDPSession } from "playwright-core";

import { graphemePrefix } from "@t3tools/shared/graphemes";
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
}

const Metadata = Schema.Struct({
  origin: Schema.String,
  formActionOrigin: Schema.String,
  fieldName: Schema.String,
  fieldType: Schema.Literals(["password", "text", "email"]),
});
const decodeRawMetadata = Schema.decodeUnknownSync(Metadata);

const FIELD_NAME_LENGTH = 256;
/** The page picks this name, so it must not add lines to a card or reverse the text around it. */
const cardFieldName = (raw: string, fallback: string) => {
  const name = raw
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")
    // Invisible formatting, such as bidi controls, and halves of a character. Joiners stay: some
    // scripts need them.
    .replace(/(?![\u200c\u200d])[\p{Cf}\p{Cs}]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  // Fillers and the braille blank count as letters or symbols but draw nothing.
  const visible = name.replace(/[\p{Default_Ignorable_Code_Point}\p{M}\s\u2800]/gu, "") !== "";
  return (visible && graphemePrefix(name, FIELD_NAME_LENGTH).trim()) || fallback;
};

const decodeMetadata = (value: unknown) => {
  const metadata = decodeRawMetadata(value);
  return { ...metadata, fieldName: cardFieldName(metadata.fieldName, metadata.fieldType) };
};
const stale = () => new BrowserCredentialError({ reason: "stale" });
const unsupported = () => new BrowserCredentialError({ reason: "unsupported" });
const COMMAND_BUDGET_MS = 10_000;
/** Frameworks render after the event, so a value they reject disappears a moment later. */
const SETTLE_MS = 100;

/** The one command that carries the value; the Chromium proof counts it. */
export const FILL_CALL = "function (value, settleMs) { return this.fill(value, settleMs); }";
const decodeOutcome = Schema.decodeUnknownSync(BrowserCredentialReceipt.fields.outcome);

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
// page-owned setters. One `input` event tells the page its field changed, because a framework
// that owns the field would otherwise submit its old value. Nothing else is dispatched.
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
  const documentAll = (selector) => Array.from(Document.prototype.querySelectorAll.call(document, selector));
  const buttonGet = (node, name) => Object.getOwnPropertyDescriptor(
    (node instanceof HTMLInputElement ? HTMLInputElement : HTMLButtonElement).prototype, name).get.call(node);
  const isButton = (node) => node instanceof HTMLInputElement || node instanceof HTMLButtonElement;
  const hasOwnAction = (node) => isButton(node) && Element.prototype.hasAttribute.call(node, 'formaction');
  const sameSite = (action, url) => action.origin === url.origin && !action.username && !action.password;
  // A submit button's own formaction replaces the form's action.
  const buttonsStayHere = (form, url) => form === null || documentAll('button[formaction], input[formaction]').every((button) =>
    !isButton(button) || buttonGet(button, 'form') !== form || !['submit', 'image'].includes(buttonGet(button, 'type')) ||
    sameSite(new URL(buttonGet(button, 'formAction'), location.href), url));
  const isOnTop = () => {
    const rect = Element.prototype.getBoundingClientRect.call(field);
    return Document.prototype.elementFromPoint.call(document, rect.x + rect.width / 2, rect.y + rect.height / 2) === field;
  };
  const canBeSeen = () => {
    if (!Element.prototype.checkVisibility.call(field, { opacityProperty: true, visibilityProperty: true })) return false;
    if (isOnTop()) return true;
    Element.prototype.scrollIntoView.call(field, { block: 'center', inline: 'center', behavior: 'instant' });
    return isOnTop();
  };
  const read = () => {
    if (!(field instanceof HTMLInputElement) || !field.isConnected || field.ownerDocument !== document ||
        inputGet('disabled') || inputGet('readOnly') || Element.prototype.matches.call(field, ':disabled')) return null;
    const type = inputGet('type');
    if (!['password', 'text', 'email'].includes(type)) return null;
    if (!Array.from(Element.prototype.getClientRects.call(field)).some((rect) => rect.width > 0 && rect.height > 0)) return null;
    const url = new URL(location.href);
    if (!['https:', 'http:'].includes(url.protocol)) return null;
    const form = inputGet('form');
    const action = new URL(form === null ? location.href : formGet(form, 'action'), location.href);
    if (!sameSite(action, url) || !buttonsStayHere(form, url) || !canBeSeen()) return null;
    const attr = (name) => Element.prototype.getAttribute.call(field, name);
    const fieldName = (attr('aria-label') || attr('name') || attr('id') || type).trim().slice(0, 1024);
    if (!fieldName) return null;
    return { origin: url.origin, formActionOrigin: action.origin, fieldType: type, fieldName,
      url: url.href, action: action.href, form };
  };
  const initial = read();
  if (initial === null) return null;
  // Not getAttribute: it can return a namespaced copy, which would hide a change to the real one.
  const attribute = (node, namespace, name) => Element.prototype.getAttributeNS.call(node, namespace, name);
  const initialName = attribute(field, null, 'name');
  // React rewrites its field's name and type on every render: it blanks the name, then restores it.
  const changesNothing = (record) => record.oldValue === attribute(record.target, record.attributeNamespace, record.attributeName) ||
    (record.target === field && record.attributeName === 'name' &&
      attribute(field, record.attributeNamespace, 'name') === initialName);
  const isBase = (node) => node.nodeType === 1 &&
    (node.nodeName === 'BASE' || Element.prototype.querySelector.call(node, 'base') !== null);
  const submitsHere = (node) => hasOwnAction(node) && buttonGet(node, 'form') === initial.form;
  const addsButton = (node) => initial.form !== null && node.nodeType === 1 && (submitsHere(node) ||
    Array.from(Element.prototype.querySelectorAll.call(node, 'button[formaction], input[formaction]')).some(submitsHere));
  const mutations = (records) => {
    for (const record of records) {
      if (record.type === 'attributes') {
        if (changesNothing(record)) continue;
        if (record.target === field || record.target === initial.form || record.target.nodeName === 'BASE' ||
            (record.attributeName === 'disabled' && contains(record.target, field)) ||
            (initial.form !== null && isButton(record.target) && buttonGet(record.target, 'form') === initial.form &&
              (record.attributeName === 'formaction' ||
                (['type', 'form'].includes(record.attributeName) && hasOwnAction(record.target))))) invalidate();
      } else {
        for (const node of record.removedNodes) {
          if (contains(node, field) || (initial.form !== null && contains(node, initial.form)) || isBase(node)) invalidate();
        }
        for (const node of record.addedNodes) if (isBase(node) || addsButton(node)) invalidate();
      }
    }
  };
  observer = new MutationObserver(mutations);
  observer.observe(document, { subtree: true, childList: true, attributes: true, attributeOldValue: true,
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
    async fill(value, settleMs) {
      if (used || inspect() === null) return 'refused';
      used = true;
      // The page may now change its own form in response; the approval has been spent.
      observer.disconnect();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, value);
      EventTarget.prototype.dispatchEvent.call(field, new Event('input', { bubbles: true, composed: true }));
      await new Promise((resolve) => setTimeout(resolve, settleMs));
      return field.isConnected && inputGet('value') === value ? 'filled' : 'uncertain';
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
  let mainFrameId: string | undefined;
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
  // An embedded frame, such as an ad, cannot move the captured field. Until the page's own frame is
  // known, every frame counts.
  const frameChanged = (event: { readonly frameId: string }) => {
    if (mainFrameId === undefined || event.frameId === mainFrameId) changed();
  };
  const frameNavigated = (event: { readonly frame: { readonly parentId?: string } }) => {
    if (event.frame.parentId === undefined) changed();
  };
  const unsubscribe = input.onInvalidation(changed);
  const contextDestroyed = (event: { readonly executionContextId: number }) => {
    if (event.executionContextId === contextId) changed();
  };
  cdp.on("Page.frameNavigated", frameNavigated);
  cdp.on("Page.navigatedWithinDocument", frameChanged);
  cdp.on("Page.frameDetached", frameChanged);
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
    cdp.off("Page.frameNavigated", frameNavigated);
    cdp.off("Page.navigatedWithinDocument", frameChanged);
    cdp.off("Page.frameDetached", frameChanged);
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
        mainFrameId = before.id;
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
    fill: (value, approvalValid, onSend) =>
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
            onSend();
            try {
              const result = await bounded(
                cdp.send("Runtime.callFunctionOn", {
                  objectId: native.binding,
                  functionDeclaration: FILL_CALL,
                  arguments: [{ value }, { value: SETTLE_MS }],
                  awaitPromise: true,
                  returnByValue: true,
                  silent: true,
                }),
                performance.now() + COMMAND_BUDGET_MS,
                signal,
              );
              if (result.exceptionDetails !== undefined) return "uncertain" as const;
              return decodeOutcome(result.result.value);
            } catch {
              return "uncertain" as const;
            }
          }),
        catch: () => stale(),
      }),
  };
});
