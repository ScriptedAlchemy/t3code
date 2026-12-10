import * as Contracts from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { grokClientShareKeys, makeGrokHostShares } from "./sharedKeys.ts";

export const grokClientModules = {
  "@t3tools/contracts": Contracts,
  "effect/Effect": Effect,
  "effect/Schema": Schema,
} satisfies Record<(typeof grokClientShareKeys)[number], object>;

export const grokClientShares = makeGrokHostShares(grokClientModules);
