# Type a feature plugin against a T3 release

Inside T3 Code, the host answers the nested remote `t3_api@t3:plugin-api` from memory. For work outside it, a running T3 Code serves the same API as a normal remote at `<origin>/federation/t3_api/`. `web/mf-manifest.json` and `node/mf-manifest.json` name their type archives, so `mf dts` can download them, and `t3_api/build` returns the options for a plugin's build. A dev server has nothing at that address until you run `node scripts/t3-api/build.ts`.

The rest of this page prepares types without a running T3 Code, from the release revision. The web host and the Node host each get their own pair of artifacts. [`appModules`](../../packages/plugin-api/src/federation.ts) lists what each one contains.

## Prepare the archives

From the T3 root with its pinned workspace dependencies, choose a new output directory for each target.

```sh
node scripts/feature-types/index.ts generate web dist/feature-types/web
node scripts/feature-types/index.ts generate node dist/feature-types/node
```

This uses the example plugin's installed MF 2.9.4 CLI and TypeScript 6.0.3. It runs `mf dts --fetch false` once per target. Keep `@mf-types.zip` and `@mf-types.d.ts` together with the revision and release checksums. Only use trusted artifacts from that release.

## Prepare a plugin's types offline

Run these commands in the same T3 toolchain. You can distribute the resulting directories to authors who have no T3 checkout.

```sh
node scripts/feature-types/index.ts consume web dist/feature-types/web dist/author/web
node scripts/feature-types/index.ts consume node dist/feature-types/node dist/author/node
```

The command gives `mf dts --generate false` explicit local data URLs for both files. It validates the extracted declarations before moving them into a new directory. Copy one entire output directory to the corresponding plugin project's `@mf-types`, including the nested `node_modules`. The ZIP includes declarations for the workspace packages the API reaches, behind type-only package exports. Several inferred Effect schemas exceed TypeScript's declaration size limit, so `contracts` and a few other files are there as TypeScript source. Tools that drop nested `node_modules` break the contract.

Use a separate no-emit project per target. For a plugin with its own `src` directory, put this in `tsconfig.types.json` next to `@mf-types`.

```json
{
  "extends": "./@mf-types/tsconfig.json",
  "compilerOptions": {
    "target": "ESNext",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "allowImportingTsExtensions": true,
    "strict": true,
    "exactOptionalPropertyTypes": true,
    "noEmit": true,
    "skipLibCheck": true,
    "types": ["node"]
  },
  "include": ["src", "@mf-types/index.d.ts"]
}
```

Use the release's Effect peer, Node types, and React and its types for web. Include `@module-federation/runtime` when using its package-level `loadRemote`. The generated paths resolve only this target's named modules. If the authoring project already sets `paths`, merge the generated entries with paths relative to their defining config. Keep those mappings out of runtime resolution.

```ts
import { defineFeatureOperation } from "t3_api/feature";
import type { FeatureClient } from "t3_api/feature-client"; // web
```

Run `tsc -p tsconfig.types.json` on each plugin. A Node feature can import `implementFeatureOperation` from `t3_api/feature-server`. Literal calls such as `loadRemote("t3_api/feature")` get MF's package overloads. Dynamic strings and instance methods need separate typing. Use Bundler resolution for these declarations. NodeNext is unqualified.

On upgrade, regenerate and consume into fresh directories, check both plugins, then replace their previous type directories as units. Keep the previous pair for rollback. This workflow runs only on request. Leave the [nested remote configuration](./federated-provider-pilot.md#import-another-remote-from-a-plugin), shared singleton versions, runtime compatibility checks and normal build DTS settings unchanged.
