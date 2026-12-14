module.exports = function nativeFederation({ types }) {
  return {
    name: "native-federation-artifacts-only",
    visitor: {
      ReturnStatement(path, state) {
        const filename = state.file.opts.filename?.replaceAll("\\", "/") ?? "";
        if (
          !/\/(?:expo|@expo\/metro-runtime)\/(?:src|build)\/async-require\/fetchThenEvalJs\.(?:ts|js)$/.test(
            filename,
          ) ||
          !types.isCallExpression(path.node.argument) ||
          !types.isIdentifier(path.node.argument.callee, { name: "eval" })
        )
          return;
        // Hermes eval runs globally. A production remote's Metro prelude must not change
        // the running host's development mode and the hooks its native dependencies call.
        const hostDevelopment = path.scope.generateUidIdentifier("hostDevelopment");
        const developmentFlag = types.memberExpression(
          types.identifier("globalThis"),
          types.identifier("__DEV__"),
        );
        path.replaceWith(
          types.blockStatement([
            types.variableDeclaration("const", [
              types.variableDeclarator(hostDevelopment, types.cloneNode(developmentFlag)),
            ]),
            types.tryStatement(
              types.blockStatement([types.returnStatement(path.node.argument)]),
              null,
              types.blockStatement([
                types.expressionStatement(
                  types.assignmentExpression(
                    "=",
                    types.cloneNode(developmentFlag),
                    types.cloneNode(hostDevelopment),
                  ),
                ),
              ]),
            ),
          ]),
        );
        path.skip();
      },
      FunctionDeclaration(path, state) {
        const filename = state.file.opts.filename?.replaceAll("\\", "/") ?? "";
        if (
          !filename.includes("/@module-federation/runtime-core/dist/utils/load.") ||
          path.node.id?.name !== "loadEsmEntry"
        )
          return;
        // Metro's loadEntry hook owns native artifacts. The browser ESM fallback
        // contains import(url), which Hermes cannot even parse.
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
