// The CLI loads the three WASM engines from the web build staged beside it.
module.exports = function officeLoader(source) {
  return source.replaceAll(
    /new URL\("\.\/generated\/(?:edit\/)?((?:docx_edit|pptx_wasm|xlsx_wasm)_bg)\.wasm",import\.meta\.url\)/g,
    (_, engine) => {
      this._module.buildInfo.officeEngine = engine;
      const assets = 'new URL("./client/assets/",import.meta.url)';
      return `new URL(process.getBuiltinModule("node:fs").readdirSync(${assets}).find((name)=>name.startsWith("${engine}-")),${assets})`;
    },
  );
};
