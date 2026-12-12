// oxlint-disable-next-line effecttsgo/node-builtin-import -- Match resolved public imports to the host's shared module identity.
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import {
  uiClientShareKeys,
  uiHostContextProducerShares,
  uiShareConfig,
} from "@t3tools/plugin-api/ui-sharing";
import reactRouterPackageJson from "@tanstack/react-router/package.json" with { type: "json" };

// `gt-react` does not export its package.json, so read the manifest above its resolved entry.
const gtReactVersion = (
  JSON.parse(
    NodeFS.readFileSync(
      NodeURL.fileURLToPath(new URL("../package.json", import.meta.resolve("gt-react"))),
      "utf8",
    ),
  ) as { version: string }
).version;

const clientShares = Object.fromEntries(
  uiClientShareKeys.flatMap((key) => {
    const config = { ...uiShareConfig(key), shareKey: key, import: false as const };
    return [
      [key, config],
      [NodeURL.fileURLToPath(import.meta.resolve(key)), config],
    ];
  }),
);

export const hostContextProducerShares = {
  ...clientShares,
  ...uiHostContextProducerShares(
    { reactRouter: reactRouterPackageJson.version, gtReact: gtReactVersion },
    (key) => NodeURL.fileURLToPath(import.meta.resolve(key)),
  ),
};
