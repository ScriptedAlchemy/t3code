const { build } = require("esbuild");
const path = require("node:path");

// Electron serializes the function across worlds, so the body must own every dependency.
module.exports = function pageWorldLoader() {
  const done = this.async();
  const root = this.rootContext;
  build({
    absWorkingDir: root,
    entryPoints: [this.resourcePath],
    platform: "browser",
    bundle: true,
    format: "iife",
    globalName: "pageWorld",
    write: false,
    metafile: true,
  })
    .then(({ outputFiles, metafile }) => {
      for (const file of Object.keys(metafile.inputs)) this.addDependency(path.resolve(root, file));
      done(
        null,
        `export function installPageWorld(host) {\n${outputFiles[0].text}\nreturn pageWorld.installPageWorld(host);\n}`,
      );
    })
    .catch(done);
};
