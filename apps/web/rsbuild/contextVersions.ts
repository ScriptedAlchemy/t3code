import router from "@tanstack/react-router/package.json" with { type: "json" };
import web from "../package.json" with { type: "json" };

// gt-react does not export its package.json. Keep the host and remote on the same exact release.
const gtReact = web.dependencies["gt-react"];
if (!/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(gtReact)) {
  throw new Error(`Expected a pinned gt-react version, found '${gtReact}'.`);
}
export const contextVersions = { reactRouter: router.version, gtReact };
