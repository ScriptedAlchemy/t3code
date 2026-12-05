module.exports = function nativeFederation({ types }) {
  return {
    name: "native-federation-artifacts-only",
    visitor: {
      FunctionDeclaration(path, state) {
        const filename = state.file.opts.filename?.replaceAll("\\", "/") ?? "";
        if (
          !filename.includes("/@module-federation/runtime-core/dist/utils/load.") ||
          path.node.id?.name !== "loadEsmEntry"
        )
          return;
        // Metro's loadEntry hook owns native artifacts. The browser ESM fallback
        // in runtime 2.9.6 contains import(url), which Hermes cannot even parse.
        path
          .get("body")
          .replaceWith(
            types.blockStatement([
              types.throwStatement(
                types.newExpression(types.identifier("Error"), [
                  types.stringLiteral("Native federation requires a Metro artifact."),
                ]),
              ),
            ]),
          );
      },
    },
  };
};
