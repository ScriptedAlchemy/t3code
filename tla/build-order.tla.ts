// Each consumer copies its producer's files into a separate release output. The order is the build
// scripts in the shipped package manifests: a script that starts `pnpm --filter <producer> run build
// &&` builds that producer first, and `&&` stops at a failure. Modeled: which script runs.
import desktopPackage from "../apps/desktop/package.json" with { type: "json" };
import docsPackage from "../apps/docs/package.json" with { type: "json" };
import marketingPackage from "../apps/marketing/package.json" with { type: "json" };
import serverPackage from "../apps/server/package.json" with { type: "json" };
import webPackage from "../apps/web/package.json" with { type: "json" };

type Name = "@t3tools/web" | "t3" | "@t3tools/desktop" | "@t3tools/docs" | "@t3tools/marketing";

const BUILD: Record<Name, string> = {
  "@t3tools/web": webPackage.scripts.build,
  t3: serverPackage.scripts.build,
  "@t3tools/desktop": desktopPackage.scripts.build,
  "@t3tools/docs": docsPackage.scripts.build,
  "@t3tools/marketing": marketingPackage.scripts.build,
};

const producerOf = (script: string) =>
  /^pnpm --filter (\S+) run build && /.exec(script)?.[1] as Name | undefined;

let built: Record<Name, boolean> = {
  "@t3tools/web": false,
  t3: false,
  "@t3tools/desktop": false,
  "@t3tools/docs": false,
  "@t3tools/marketing": false,
};

// Runs a script of `name`: first every producer its script chain names, then the package itself.
function run(name: Name, script: string) {
  const chain: Name[] = [];
  for (let next = producerOf(script); next !== undefined && chain.length < 5;) {
    chain.unshift(next);
    next = producerOf(BUILD[next]);
  }
  for (const producer of chain) built[producer] = true;
  built[name] = true;
}

export function buildWeb() {
  run("@t3tools/web", BUILD["@t3tools/web"]);
}

export function buildServer() {
  run("t3", BUILD.t3);
}

export function buildDesktop(script: "build" | "build:bundle" | "dev" | "dev:electron") {
  run("@t3tools/desktop", desktopPackage.scripts[script]);
}

export function buildDocs() {
  run("@t3tools/docs", BUILD["@t3tools/docs"]);
}

export function buildMarketing() {
  run("@t3tools/marketing", BUILD["@t3tools/marketing"]);
}

export const serverHasWeb = () => !built.t3 || built["@t3tools/web"];
export const desktopHasServer = () => !built["@t3tools/desktop"] || built.t3;
export const marketingHasDocs = () => !built["@t3tools/marketing"] || built["@t3tools/docs"];
