const { transformAsync } = require("@babel/core");
const babelConfig = require("../babel.config.js")({ cache: () => {} });

module.exports = function releaseBabelLoader(code) {
  const done = this.async();
  const { platform } = this.getOptions();
  transformAsync(code, {
    ...babelConfig,
    presets: babelConfig.presets.map(([name, options]) => [
      require.resolve(name),
      // Tests run in Node, so inline Babel helpers in place of Metro runtime imports.
      { ...options, enableBabelRuntime: false },
    ]),
    filename: this.resourcePath,
    babelrc: false,
    configFile: false,
    sourceMaps: true,
    caller: {
      name: "metro",
      bundler: "metro",
      platform,
      isDev: false,
      isServer: false,
      isNodeModule: false,
      supportsStaticESM: true,
      supportsReactCompiler: true,
    },
  }).then((result) => done(null, result?.code ?? code, result?.map), done);
};
