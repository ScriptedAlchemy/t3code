import type { ComponentType } from "react";

// The pinned Metro bootstrap ships TSX with conflicting global declarations, so keep its source out of the app compiler.
const {
  withAsyncStartup,
}: {
  readonly withAsyncStartup: (
    app: () => { readonly default: ComponentType },
  ) => () => ComponentType;
} = require("@module-federation/metro/bootstrap");

export { withAsyncStartup };
