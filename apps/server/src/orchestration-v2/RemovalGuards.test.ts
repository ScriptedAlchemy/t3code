import { ChatAttachment, OrchestrationV2DomainEvent } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

/** Finds every place in a schema that holds what `isTarget` accepts, as dotted paths. */
function pathsTo(root: Schema.Top["ast"], isTarget: (node: unknown) => boolean) {
  const paths = new Set<string>();
  const visit = (node: unknown, path: ReadonlyArray<string>, above: ReadonlyArray<unknown>) => {
    if (!Predicate.isObject(node) || above.includes(node)) return;
    if (isTarget(node)) {
      paths.add(path.join("."));
      return;
    }
    const inside = [...above, node];
    const each = (key: string, next = path) => {
      const children = Reflect.get(node, key);
      if (Array.isArray(children)) for (const child of children) visit(child, next, inside);
    };
    each("types");
    each("elements");
    each("rest");
    each("typeParameters");
    const thunk = Reflect.get(node, "thunk");
    if (typeof thunk === "function") visit(thunk(), path, inside);
    for (const key of ["propertySignatures", "indexSignatures"]) {
      const signatures = Reflect.get(node, key);
      if (!Array.isArray(signatures)) continue;
      for (const { name, type } of signatures)
        visit(type, [...path, name === undefined ? "*" : String(name)], inside);
    }
  };
  visit(root, [], []);
  return [...paths].sort();
}

const memberShape = (node: unknown) => {
  const signatures = Predicate.isObject(node) ? Reflect.get(node, "propertySignatures") : undefined;
  return Array.isArray(signatures)
    ? signatures
        .map(({ name }) => String(name))
        .sort()
        .join()
    : undefined;
};

it("knows every place an event can name a stored file", () => {
  // Optional fields copy the schema, so files are recognised by their fields.
  const types: unknown = Reflect.get(ChatAttachment.ast, "types");
  assert.isArray(types);
  const shapes = new Set((types as ReadonlyArray<unknown>).map(memberShape));
  assert.isFalse(shapes.has(undefined));
  assert.deepEqual(
    pathsTo(OrchestrationV2DomainEvent.ast, (node) => shapes.has(memberShape(node))),
    // Each of these is read by `filesUsedBy`. Add a new one there and to `claimGroup` first.
    [
      "payload.attachments",
      "payload.guestShare.messages.attachments",
      "payload.questionAnswer.attachmentsByQuestionId.*",
    ],
  );
});
