// oxlint-disable-next-line effecttsgo/node-builtin-import -- Producer build configs run synchronously, outside Effect.
import * as NodeFS from "node:fs";

const CONTRACTS = "@t3tools/contracts";

/**
 * Points a producer's contract subpath imports at the host's `@t3tools/contracts` share. Hosts share
 * only the root, so an unmapped subpath would bundle a second copy of its schemas and error classes.
 */
export function shareContractSubpaths<Config>(
  shares: Readonly<Record<string, Config>>,
  resolve: (request: string) => string,
): Record<string, Config> {
  const config = shares[CONTRACTS];
  if (config === undefined) return { ...shares };
  const root = NodeFS.readFileSync(resolve(CONTRACTS), "utf8");
  const subpaths = [...root.matchAll(/^export \* from "\.\/(\w+)\.ts";$/gm)].map(
    ([, name]) => `${CONTRACTS}/${name}`,
  );
  return {
    ...shares,
    ...Object.fromEntries(
      subpaths.flatMap((request) => [
        [request, config],
        [resolve(request), config],
      ]),
    ),
  };
}
