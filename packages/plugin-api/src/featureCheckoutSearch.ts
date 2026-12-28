import * as Schema from "effect/Schema";

const Literal = Schema.String.check(
  Schema.isMaxLength(256),
  Schema.isPattern(/^[^\0\r\n]*[^\0\r\n\t ][^\0\r\n]*$/),
);

/**
 * Works like `checkoutBytes`, but only for a request with `checkoutSearch: 1`. A term matches a line
 * that holds its literals in order. Case matters, an ASCII letter, digit or `_` at the end of a
 * literal must end a word, and spaces match any spaces or tabs, or none.
 */
export const FeatureCheckoutSearchQuery = Schema.Struct({
  terms: Schema.NonEmptyArray(Schema.NonEmptyArray(Literal).check(Schema.isMaxLength(8))).check(
    Schema.isMaxLength(32),
  ),
});
export type FeatureCheckoutSearchQuery = typeof FeatureCheckoutSearchQuery.Type;

/** Use the paths only once `ready` arrives. After `unavailable`, no answer is complete. */
export const FeatureCheckoutSearchFrame = Schema.Union([
  Schema.Struct({
    /** Candidates to prove with `checkoutBytes`. `terms` are indexes into the query. */
    found: Schema.Array(Schema.Struct({ path: Schema.String, terms: Schema.Array(Schema.Int) })),
  }),
  Schema.Struct({
    /**
     * Tracked files that may differ from what Git stored, so read each before ruling it out.
     * Neither list has untracked files, links, nested repositories or excluded folders.
     */
    unsearched: Schema.Array(Schema.String),
  }),
  Schema.Struct({ state: Schema.Literals(["ready", "denied", "unavailable"]) }),
]);
export type FeatureCheckoutSearchFrame = typeof FeatureCheckoutSearchFrame.Type;
