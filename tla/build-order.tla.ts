// Each consumer copies its producer's files into a separate release output.
// Independent branches can run in either order. A failed producer never finishes.
const WEB_BEFORE_SERVER: boolean = true;
const SERVER_BEFORE_DESKTOP: boolean = true;
const DOCS_BEFORE_MARKETING: boolean = true;

let web = false;
let server = false;
let desktop = false;
let docs = false;
let marketing = false;

export function buildWeb() {
  web = true;
}

export function buildServer() {
  if (WEB_BEFORE_SERVER && !web) return;
  server = true;
}

export function buildDesktop() {
  if (SERVER_BEFORE_DESKTOP && !server) return;
  desktop = true;
}

export function buildDocs() {
  docs = true;
}

export function buildMarketing() {
  if (DOCS_BEFORE_MARKETING && !docs) return;
  marketing = true;
}

export const serverHasWeb = () => !server || web;
export const desktopHasServer = () => !desktop || server;
export const marketingHasDocs = () => !marketing || docs;
