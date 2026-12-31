// Each consumer copies its producer's files into a separate release output. Which build runs first
// is production code: scripts/lib/build-order.ts, which scripts/build-producer.ts follows from the
// server, desktop and marketing build scripts. Modeled: builds finishing, in any order that code
// allows. A failed producer never finishes, and its consumer's script stops there.
import { buildsFirst, type BuildTarget } from "../scripts/lib/build-order.ts";

let web = false;
let server = false;
let desktop = false;
let docs = false;
let marketing = false;

const ready = (target: BuildTarget) => {
  const first = buildsFirst(target);
  return (
    first === undefined ||
    (first === "web" && web) ||
    (first === "server" && server) ||
    (first === "docs" && docs)
  );
};

export function buildWeb() {
  if (!ready("web")) return;
  web = true;
}

export function buildServer() {
  if (!ready("server")) return;
  server = true;
}

export function buildDesktop() {
  if (!ready("desktop")) return;
  desktop = true;
}

export function buildDocs() {
  if (!ready("docs")) return;
  docs = true;
}

export function buildMarketing() {
  if (!ready("marketing")) return;
  marketing = true;
}

export const serverHasWeb = () => !server || web;
export const desktopHasServer = () => !desktop || server;
export const marketingHasDocs = () => !marketing || docs;
