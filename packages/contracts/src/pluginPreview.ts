import * as Schema from "effect/Schema";

import { PluginOperationDeclaration } from "./plugins.ts";

export const PluginPreviewDeclaration = Schema.Struct({
  localId: PluginOperationDeclaration.fields.localId,
  version: PluginOperationDeclaration.fields.version,
  title: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
});
