import { ThreadKindDeclaration } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const FeatureThreadKindDeclaration = ThreadKindDeclaration;
export type FeatureThreadKindDeclaration = typeof FeatureThreadKindDeclaration.Type;

/** A thread kind's exported half: its declaration and the codec that validates its configuration. */
export interface FeatureThreadKindImplementation {
  readonly declaration: FeatureThreadKindDeclaration;
  readonly config: Schema.Codec<unknown, unknown>;
}

const Implementation = Schema.Struct({
  declaration: FeatureThreadKindDeclaration,
  config: Schema.declare((value): value is Schema.Codec<unknown, unknown> =>
    Schema.isSchema(value),
  ),
});
const decodeImplementation = Schema.decodeUnknownSync(Implementation, {
  onExcessProperty: "error",
});
const sameDeclaration = Schema.toEquivalence(FeatureThreadKindDeclaration);

export function validateFeatureThreadKindImplementation(
  value: unknown,
  declaration: FeatureThreadKindDeclaration,
): FeatureThreadKindImplementation {
  const implementation = decodeImplementation(value);
  if (!sameDeclaration(implementation.declaration, declaration))
    throw new Error("A feature exported a different thread kind declaration.");
  return implementation;
}
