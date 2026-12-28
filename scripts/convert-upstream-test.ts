#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as ts from "typescript-legacy";

const core = new Set([
  "afterAll",
  "afterEach",
  "assert",
  "beforeAll",
  "beforeEach",
  "describe",
  "expect",
  "it",
  "onTestFailed",
  "onTestFinished",
  "test",
  "Mock",
  "Mocked",
  "MockedClass",
  "MockedFunction",
  "MockedObject",
  "MockInstance",
  "TestContext",
]);
const mockMethods = new Set([
  "advanceTimersByTime",
  "advanceTimersByTimeAsync",
  "advanceTimersToNextFrame",
  "advanceTimersToNextTimer",
  "advanceTimersToNextTimerAsync",
  "clearAllMocks",
  "clearAllTimers",
  "doMock",
  "doUnmock",
  "fn",
  "getRealSystemTime",
  "getTimerCount",
  "hoisted",
  "importActual",
  "importMock",
  "isFakeTimers",
  "isMockFunction",
  "mock",
  "mocked",
  "mockObject",
  "resetAllMocks",
  "resetConfig",
  "resetModules",
  "restoreAllMocks",
  "runAllTicks",
  "runAllTimers",
  "runAllTimersAsync",
  "runOnlyPendingTimers",
  "runOnlyPendingTimersAsync",
  "setConfig",
  "setSystemTime",
  "spyOn",
  "stubEnv",
  "stubGlobal",
  "unmock",
  "unstubAllEnvs",
  "unstubAllGlobals",
  "useFakeTimers",
  "useRealTimers",
  "waitFor",
  "waitUntil",
]);
const browserSymbols = new Set(["page", "commands", "Locator"]);
const locatorQueries = new Set([
  "getByRole",
  "getByText",
  "getByLabelText",
  "getByLabel",
  "getByPlaceholder",
  "getByAltText",
  "getByTitle",
  "getByTestId",
  "locator",
  "filter",
  "first",
  "last",
  "nth",
  "frameLocator",
]);
const browserMatchers = new Set([
  "toBeVisible",
  "toBeHidden",
  "toBeEnabled",
  "toBeDisabled",
  "toBeChecked",
  "toBeUnchecked",
  "toBeAttached",
  "toBeDetached",
  "toBeEditable",
  "toBeFocused",
  "toBeEmpty",
  "toBeInViewport",
  "toHaveText",
  "toContainText",
  "toHaveRole",
  "toHaveAccessibleName",
  "toHaveAccessibleDescription",
  "toHaveValue",
  "toHaveValues",
  "toHaveId",
  "toHaveAttribute",
  "toHaveClass",
  "toContainClass",
  "toHaveCount",
  "toHaveCSS",
  "toHaveJSProperty",
]);
const browserMatcherNames: Readonly<Record<string, string>> = {
  toBeInTheDocument: "toBeAttached",
  toHaveFocus: "toBeFocused",
  toBeEmptyDOMElement: "toBeEmpty",
  toHaveTextContent: "toHaveText",
  // Rstest's toHaveClass compares the whole class attribute.
  toHaveClass: "toContainClass",
};
const browserActions: Readonly<Record<string, number>> = {
  click: 1,
  dblClick: 1,
  clear: 1,
  hover: 1,
  fill: 2,
};
const testHooks = new Set(["afterAll", "afterEach", "beforeAll", "beforeEach"]);
const mockCleanupMethods = new Set([
  "clearAllMocks",
  "resetAllMocks",
  "restoreAllMocks",
  "unstubAllEnvs",
  "unstubAllGlobals",
  "useRealTimers",
]);

const legacyModules: Readonly<Record<string, string>> = {
  vitest: "@rstest/core",
  "vite-plus/test": "@rstest/core",
  "@effect/vitest": "effect-rstest",
  "@effect/vitest/utils": "effect-rstest/utils",
  "@vitest/browser/context": "@rstest/browser",
  "vitest/browser": "@rstest/browser",
  "vite-plus/test/browser": "@rstest/browser",
};
const runnerModules = new Set(Object.values(legacyModules));
const isLegacyModule = (name: string) =>
  /^(?:vitest(?:\/|$)|@vitest\/|@effect\/vitest(?:\/|$)|vite-plus\/test(?:\/|$))/.test(name);

const mockCall = new RegExp(`\\b(?:vi|vitest)\\.(?:${[...mockMethods].join("|")})\\s*[(<]`);
const hasLegacyCode = (text: string) =>
  mockCall.test(text) ||
  [...text.matchAll(/\b(?:from|import|require)\s*\(?\s*["'`]([^"'`\s]+)["'`]/g)].some(([, name]) =>
    isLegacyModule(name!),
  );

export const isTestPath = (file: string) =>
  /\.(?:test|spec|story)\.[cm]?[jt]sx?$/.test(file) &&
  !/(?:^|\/)(?:\.repos|node_modules|\.git|\.t3)(?:\/|$)/.test(file);

interface Diagnostic {
  readonly line: number;
  readonly message: string;
}

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

interface Binding {
  readonly imported: string;
  readonly local: string;
  readonly legacy: boolean;
}

type BrowserHelper = "asLocator" | "pressKeys" | "typeKeys" | "commands" | "page";

export function convertUpstreamTest(file: string, source: string) {
  const path = "/test/" + file.slice(file.lastIndexOf("/") + 1);
  const options: ts.CompilerOptions = {
    allowJs: true,
    noLib: true,
    noResolve: true,
    target: ts.ScriptTarget.Latest,
  };
  const host = ts.createCompilerHost(options);
  const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  host.getSourceFile = (name) => (name === path ? tree : undefined);
  const program = ts.createProgram([path], options, host);
  const diagnostics: Diagnostic[] = [];
  const edits: Edit[] = [];
  const lineAt = (start: number) => tree.getLineAndCharacterOfPosition(start).line + 1;
  const report = (node: ts.Node, message: string) =>
    diagnostics.push({ line: lineAt(node.getStart(tree)), message });
  const edit = (start: number, end: number, text: string) => edits.push({ start, end, text });
  const replace = (node: ts.Node, text: string) => edit(node.getStart(tree), node.getEnd(), text);
  const textOf = (node: ts.Node) => node.getText(tree);
  const failure = () => ({
    code: source,
    diagnostics: diagnostics.sort(
      (a, b) => a.line - b.line || a.message.localeCompare(b.message, "en"),
    ),
  });

  if (!isTestPath(file)) {
    return {
      code: source,
      diagnostics: [{ line: 1, message: "expected a test, spec, or story file" }],
    };
  }
  for (const error of program.getSyntacticDiagnostics(tree)) {
    diagnostics.push({
      line: lineAt(error.start ?? 0),
      message: ts.flattenDiagnosticMessageText(error.messageText, " "),
    });
  }
  if (diagnostics.length > 0) return failure();

  const checker = program.getTypeChecker();
  const identifiers = new Set<string>();
  function collectNames(node: ts.Node) {
    if (ts.isIdentifier(node)) identifiers.add(node.text);
    ts.forEachChild(node, collectNames);
  }
  collectNames(tree);
  const uniqueName = (preferred: string) => {
    let name = preferred;
    for (let i = 2; identifiers.has(name); i++) name = preferred + i;
    identifiers.add(name);
    return name;
  };

  const runnerBindings = new Map<ts.Symbol, Binding>();
  // Helpers a converted file already imports, by exported name.
  const rstestImports = new Map<string, ts.ImportSpecifier>();
  const browserImports = new Map<ts.ImportDeclaration, ts.ImportSpecifier[]>();
  const browserHelpers = new Map<BrowserHelper, string>();
  const browser =
    /\.browser\.(?:test|spec)\./.test(file) ||
    tree.statements.some(
      (statement) =>
        ts.isImportDeclaration(statement) &&
        ts.isStringLiteral(statement.moduleSpecifier) &&
        (legacyModules[statement.moduleSpecifier.text] ?? statement.moduleSpecifier.text) ===
          "@rstest/browser",
    );
  const webBrowser = browser && file.startsWith("apps/web/");
  const hasLegacyImport = tree.statements.some(
    (statement) =>
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      isLegacyModule(statement.moduleSpecifier.text),
  );
  const renderBindings = new Set<ts.Symbol>();

  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue;
    const from = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    const named = clause?.namedBindings;
    if (
      webBrowser &&
      /(?:^|\/)render(?:\.[jt]sx?)?$/.test(from) &&
      named &&
      ts.isNamedImports(named)
    ) {
      for (const spec of named.elements) {
        if ((spec.propertyName ?? spec.name).text !== "render") continue;
        const symbol = checker.getSymbolAtLocation(spec.name);
        if (symbol) renderBindings.add(symbol);
      }
    }
    if (runnerModules.has(from) || /(?:^|\/)browserActions(?:\.ts)?$/.test(from)) {
      if (!clause || clause.isTypeOnly || !named || !ts.isNamedImports(named)) continue;
      for (const spec of named.elements) {
        const symbol = checker.getSymbolAtLocation(spec.name);
        if (spec.isTypeOnly || !symbol) continue;
        const imported = (spec.propertyName ?? spec.name).text;
        rstestImports.set(imported, spec);
        if (runnerModules.has(from))
          runnerBindings.set(symbol, { imported, local: spec.name.text, legacy: false });
      }
      continue;
    }
    if (!isLegacyModule(from)) continue;
    const to = legacyModules[from];
    if (!to || clause?.name || !named || !ts.isNamedImports(named) || statement.attributes) {
      report(statement.moduleSpecifier, `review import from ${from}`);
      continue;
    }
    replace(statement.moduleSpecifier, JSON.stringify(to));
    for (const spec of named.elements) {
      const imported = (spec.propertyName ?? spec.name).text;
      let local = spec.name.text;
      if (to === "@rstest/browser") {
        if (imported === "userEvent" || imported === "cdp") {
          const removed = browserImports.get(statement) ?? [];
          removed.push(spec);
          browserImports.set(statement, removed);
        } else if (!browserSymbols.has(imported)) {
          report(spec, `browser import ${imported} requires a compatible Rstest API`);
        }
      } else if (imported === "vi" || imported === "vitest") {
        if (!spec.propertyName && !identifiers.has("rs")) {
          local = uniqueName("rs");
          replace(spec.name, local);
        } else if (spec.propertyName) {
          replace(spec.propertyName, "rs");
        } else {
          replace(spec.name, `rs as ${local}`);
        }
      } else if (
        !core.has(imported) &&
        !(to === "effect-rstest" && ["layer", "flakyTest", "makeMethods"].includes(imported)) &&
        !(
          to === "effect-rstest/utils" &&
          ["assertSome", "assertNone", "assertSuccess", "assertFailure", "assertExit"].includes(
            imported,
          )
        )
      ) {
        report(spec, `verify the Rstest export for ${imported}`);
      }
      const symbol = checker.getSymbolAtLocation(spec.name);
      if (symbol) runnerBindings.set(symbol, { imported, local, legacy: true });
    }
  }

  function symbolOf(node: ts.Identifier) {
    return ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node);
  }

  function isUndeclared(node: ts.Identifier) {
    const { parent } = node;
    const isMemberName =
      !ts.isShorthandPropertyAssignment(parent) &&
      (("name" in parent && parent.name === node) ||
        ("propertyName" in parent && parent.propertyName === node) ||
        ("label" in parent && parent.label === node) ||
        (ts.isQualifiedName(parent) && parent.right === node));
    return !isMemberName && !symbolOf(node);
  }

  function rstestLocal(imported: string, at: ts.Node) {
    const spec = rstestImports.get(imported);
    const symbol = spec && checker.getSymbolAtLocation(spec.name);
    if (!symbol) return undefined;
    const name = spec.name.text;
    // A parameter or local can shadow the import at this node.
    return checker.resolveName(name, at, ts.SymbolFlags.Value, false) === symbol ? name : undefined;
  }

  function bindingOf(node: ts.Node): Binding | undefined {
    if (!ts.isIdentifier(node)) return undefined;
    const symbol = symbolOf(node);
    if (symbol) return runnerBindings.get(symbol);
    // Upstream lines merged into a converted file use Vitest names that nothing imports.
    if (!isUndeclared(node)) return undefined;
    if (node.text === "vi" || node.text === "vitest") {
      const local = rstestLocal("rs", node);
      return local ? { imported: "vi", local, legacy: true } : undefined;
    }
    return browser && (node.text === "userEvent" || node.text === "cdp")
      ? { imported: node.text, local: node.text, legacy: true }
      : undefined;
  }

  function helper(name: BrowserHelper, at: ts.Node) {
    const existing = rstestLocal(name, at) ?? browserHelpers.get(name);
    if (existing) return existing;
    const local = uniqueName(name);
    browserHelpers.set(name, local);
    return local;
  }

  function receiverOf(
    node: ts.Expression,
    names: ReadonlySet<string>,
    seen = new Set<ts.Symbol>(),
  ): boolean {
    if (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node)) {
      return receiverOf(node.expression, names, seen);
    }
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node);
      if (!symbol || seen.has(symbol)) return false;
      if (names.has("page") && bindingOf(node)?.imported === "page") return true;
      seen.add(symbol);
      const declaration = symbol.valueDeclaration;
      return !!(
        declaration &&
        ts.isVariableDeclaration(declaration) &&
        declaration.initializer &&
        receiverOf(declaration.initializer, names, seen)
      );
    }
    if (!ts.isCallExpression(node)) return false;
    if (ts.isIdentifier(node.expression)) {
      const symbol = checker.getSymbolAtLocation(node.expression);
      return !!(names.has("render") && symbol && renderBindings.has(symbol));
    }
    return (
      ts.isPropertyAccessExpression(node.expression) &&
      locatorQueries.has(node.expression.name.text) &&
      receiverOf(node.expression.expression, names, seen)
    );
  }
  const browserReceivers = new Set(["page", "render"]);

  function convertBrowserAction(call: ts.CallExpression, access: ts.PropertyAccessExpression) {
    const action = access.name.text;
    const [target, value] = call.arguments;
    if (
      !webBrowser ||
      call.questionDotToken ||
      access.questionDotToken ||
      call.arguments.some(ts.isSpreadElement)
    ) {
      report(access, `review browser action userEvent.${action}`);
    } else if (action === "keyboard" && target && call.arguments.length === 1) {
      replace(access, helper("pressKeys", access));
    } else if (action === "type" && call.arguments.length === 2 && value) {
      replace(access, helper("typeKeys", access));
    } else if (action === "tab" && call.arguments.length <= 1) {
      replace(access, `${helper("page", access)}.keyboard.tab`);
    } else if (
      target &&
      Object.hasOwn(browserActions, action) &&
      browserActions[action] === call.arguments.length
    ) {
      const method = action === "dblClick" ? "dblclick" : action;
      // Keep the target expression available for locator rewrites.
      const prefix = receiverOf(target, browserReceivers) ? "" : helper("asLocator", access) + "(";
      edit(access.getStart(tree), target.getStart(tree), prefix);
      const suffix = (prefix ? ")" : "") + "." + method + "(";
      if (value) edit(target.getEnd(), value.getStart(tree), suffix);
      else edit(target.getEnd(), call.getEnd(), suffix + ")");
    } else {
      report(access, `review browser action userEvent.${action}`);
    }
    // Vitest's key descriptor grammar also supports repeat counts, codes and escaped braces.
    if (action === "keyboard" || action === "type") {
      const keys = action === "keyboard" ? target : value;
      if (!keys || !ts.isStringLiteralLike(keys) || /\[|\{\{|\}\}|>\d/.test(keys.text)) {
        report(access, `verify the key sequence for userEvent.${action}`);
      }
    }
  }

  function convertBrowserMatcher(call: ts.CallExpression, access: ts.PropertyAccessExpression) {
    let base = access.expression;
    if (ts.isPropertyAccessExpression(base) && base.name.text === "not") base = base.expression;
    if (
      !ts.isCallExpression(base) ||
      !ts.isPropertyAccessExpression(base.expression) ||
      base.expression.name.text !== "element"
    )
      return;
    const expectBinding = bindingOf(base.expression.expression);
    if (expectBinding?.imported !== "expect") return;
    const name = access.name.text;
    // Both runners have toHaveClass, so a converted file means Rstest's.
    if (name === "toHaveClass" && !expectBinding.legacy) return;
    const mapped = Object.hasOwn(browserMatcherNames, name) ? browserMatcherNames[name]! : name;
    const [expected] = call.arguments;
    if (
      !browserMatchers.has(mapped) ||
      (name === "toHaveClass" &&
        !(
          call.arguments.length === 1 &&
          expected &&
          ts.isStringLiteralLike(expected) &&
          /^\S+$/.test(expected.text)
        )) ||
      (name === "toHaveTextContent" && call.arguments.length !== 1)
    ) {
      report(access.name, `review browser matcher ${name}`);
      return;
    }
    if (mapped !== name) replace(access.name, mapped);
    const [target, timeout] = base.arguments;
    let matcherArity = mapped.startsWith("toHave") || mapped.startsWith("toContain") ? 1 : 0;
    if (
      mapped === "toHaveAttribute" &&
      call.arguments[1] &&
      !ts.isObjectLiteralExpression(call.arguments[1])
    )
      matcherArity = 2;
    if (
      base.arguments.length === 2 &&
      target &&
      timeout &&
      ts.isObjectLiteralExpression(timeout) &&
      timeout.properties.every(
        (prop) =>
          ts.isPropertyAssignment(prop) &&
          ts.isIdentifier(prop.name) &&
          prop.name.text === "timeout",
      ) &&
      call.arguments.length === matcherArity
    ) {
      edit(target.getEnd(), base.arguments.end, "");
      edit(
        call.arguments.end,
        call.arguments.end,
        (call.arguments.length ? ", " : "") + textOf(timeout),
      );
    } else if (base.arguments.length !== 1) {
      report(base, "move expect.element options to the Rstest matcher");
    }
    if (mapped === "toHaveValue" && call.arguments[0] && ts.isNumericLiteral(call.arguments[0])) {
      replace(call.arguments[0], JSON.stringify(call.arguments[0].text));
    }
  }

  function convertMockFactory(
    call: ts.CallExpression,
    access: ts.PropertyAccessExpression,
    local: string,
  ) {
    const [module, factory] = call.arguments;
    if (!factory || ts.isObjectLiteralExpression(factory)) return;
    if (!ts.isArrowFunction(factory) && !ts.isFunctionExpression(factory)) {
      report(factory, `verify that the ${access.name.text} factory is synchronous`);
      return;
    }
    if (
      (ts.isFunctionExpression(factory) && factory.asteriskToken) ||
      factory.parameters.length > 1
    ) {
      report(factory, "review the module mock factory signature");
      return;
    }
    const param = factory.parameters[0];
    const async = factory.modifiers?.find(
      (modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword,
    );
    if (param && (!ts.isIdentifier(param.name) || param.initializer || param.dotDotDotToken)) {
      report(param, "review the original-module callback parameter");
      return;
    }
    if (!async && !param) return;
    const moduleName =
      module &&
      (ts.isStringLiteralLike(module)
        ? module
        : ts.isCallExpression(module) &&
            module.expression.kind === ts.SyntaxKind.ImportKeyword &&
            module.arguments.length === 1 &&
            ts.isStringLiteralLike(module.arguments[0]!)
          ? module.arguments[0]
          : undefined);
    const original = param && checker.getSymbolAtLocation(param.name);
    const originalCalls = new Set<ts.AwaitExpression>();
    let returnsObject = !ts.isBlock(factory.body) && isObject(factory.body);
    function inspect(node: ts.Node, nested: boolean) {
      if (ts.isAwaitExpression(node) && !nested) {
        if (
          ts.isCallExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          original &&
          checker.getSymbolAtLocation(node.expression.expression) === original &&
          node.expression.arguments.length === 0 &&
          moduleName &&
          ts.isStringLiteralLike(moduleName)
        ) {
          const specifier = JSON.stringify(moduleName.text);
          const type =
            node.expression.typeArguments?.[0]?.getText(tree) ?? `typeof import(${specifier})`;
          replace(node, `${local}.requireActual<${type}>(${specifier})`);
          originalCalls.add(node);
        } else {
          report(node, "await in a synchronous Rstest mock factory needs a manual rewrite");
        }
      }
      if (ts.isForOfStatement(node) && node.awaitModifier && !nested) {
        report(node, "asynchronous iteration in a mock factory needs a manual rewrite");
      }
      if (ts.isReturnStatement(node) && !nested) {
        if (node.expression && isObject(node.expression)) returnsObject = true;
        else report(node, "verify the mock factory returns an object synchronously");
      }
      if (
        ts.isIdentifier(node) &&
        original &&
        checker.getSymbolAtLocation(node) === original &&
        !(
          ts.isCallExpression(node.parent) &&
          node.parent.expression === node &&
          ts.isAwaitExpression(node.parent.parent) &&
          originalCalls.has(node.parent.parent)
        )
      ) {
        report(node, "review the original-module callback usage");
      }
      ts.forEachChild(node, (child) =>
        inspect(child, nested || ts.isFunctionLike(node) || ts.isClassLike(node)),
      );
    }
    inspect(factory.body, false);
    if (!returnsObject) report(factory, "verify the mock factory returns an object synchronously");
    if (async) {
      const end = async.getEnd();
      const spaces = /^[ \t]*/.exec(source.slice(end))![0].length;
      edit(async.getStart(tree), end + spaces, "");
    }
    if (param) {
      const start = param.getStart(tree);
      const parenthesized =
        factory.parameters.pos > factory.getStart(tree) &&
        source[factory.parameters.pos - 1] === "(";
      if (parenthesized) {
        edit(start, factory.parameters.end + (factory.parameters.hasTrailingComma ? 1 : 0), "");
      } else {
        replace(param, "()");
      }
    }
  }

  function isObject(expression: ts.Expression): boolean {
    if (
      ts.isParenthesizedExpression(expression) ||
      ts.isAsExpression(expression) ||
      ts.isSatisfiesExpression(expression)
    )
      return isObject(expression.expression);
    return ts.isObjectLiteralExpression(expression);
  }

  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node)) return;
    const reexport = ts.isExportDeclaration(node)
      ? node.moduleSpecifier
      : ts.isExternalModuleReference(node)
        ? node.expression
        : undefined;
    if (reexport && ts.isStringLiteral(reexport) && isLegacyModule(reexport.text)) {
      report(node, "rewrite the test runner re-export");
    }
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal) &&
      isLegacyModule(node.argument.literal.text)
    ) {
      report(node, "rewrite the test runner type import");
    }
    if (
      (ts.isStringLiteralLike(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddleOrTemplateTail(node)) &&
      hasLegacyCode(node.text)
    ) {
      report(node, "review the Vitest code inside this string");
    }
    if (ts.isCallExpression(node)) {
      const [first] = node.arguments;
      if (
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        !(first && ts.isStringLiteralLike(first))
      ) {
        report(node, "review the computed import(); Rstest needs a module from the test bundle");
      }
      const callee = bindingOf(node.expression)?.imported;
      if (
        callee &&
        testHooks.has(callee) &&
        first &&
        ts.isArrowFunction(first) &&
        ts.isCallExpression(first.body) &&
        ts.isPropertyAccessExpression(first.body.expression) &&
        mockCleanupMethods.has(first.body.expression.name.text)
      ) {
        const owner = bindingOf(first.body.expression.expression)?.imported;
        if (owner === "vi" || owner === "vitest") {
          edit(first.body.getStart(tree), first.body.getStart(tree), "{ ");
          edit(first.body.getEnd(), first.body.getEnd(), "; }");
        }
      }
      if (
        first &&
        ts.isStringLiteralLike(first) &&
        isLegacyModule(first.text) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === "require"))
      ) {
        report(node, "rewrite the dynamic test runner import");
      }
      if (ts.isPropertyAccessExpression(node.expression)) {
        const access = node.expression;
        const binding = bindingOf(access.expression);
        const name = access.name.text;
        if (binding?.imported === "vi" || binding?.imported === "vitest") {
          if (name === "mock" || name === "doMock") convertMockFactory(node, access, binding.local);
          if (
            name === "hoisted" &&
            first &&
            (ts.isArrowFunction(first) || ts.isFunctionExpression(first)) &&
            first.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword)
          ) {
            report(first, "async hoisted fixture needs a synchronous Rstest rewrite");
          }
        }
        if (binding?.imported === "userEvent") convertBrowserAction(node, access);
        if (browser) {
          convertBrowserMatcher(node, access);
          if (name === "getByLabelText" && receiverOf(access.expression, browserReceivers)) {
            replace(access.name, "getByLabel");
          }
          if (
            // Rstest locators have all() too.
            (["element", "elements", "query"].includes(name) ||
              (name === "all" && hasLegacyImport)) &&
            receiverOf(access.expression, browserReceivers)
          ) {
            report(access, `review the Rstest locator equivalent for .${name}()`);
          }
        }
        if (
          name === "send" &&
          webBrowser &&
          ts.isCallExpression(access.expression) &&
          access.expression.arguments.length === 0 &&
          bindingOf(access.expression.expression)?.imported === "cdp" &&
          first &&
          ts.isStringLiteralLike(first)
        ) {
          replace(access, `${helper("commands", node)}.sendCdp`);
        }
      }
    }

    if (ts.isIdentifier(node)) {
      const binding = bindingOf(node);
      if (binding?.imported === "vi" || binding?.imported === "vitest") {
        if (
          ts.isPropertyAccessExpression(node.parent) &&
          node.parent.expression === node &&
          mockMethods.has(node.parent.name.text)
        ) {
          if (binding.local !== node.text) replace(node, binding.local);
        } else {
          report(node, `review unsupported or indirect use of ${node.text}`);
        }
      }
      if (
        binding?.imported === "userEvent" &&
        !(
          ts.isPropertyAccessExpression(node.parent) &&
          node.parent.expression === node &&
          ts.isCallExpression(node.parent.parent) &&
          node.parent.parent.expression === node.parent
        )
      ) {
        report(node, "review indirect browser userEvent usage");
      }
      if (binding?.imported === "cdp") {
        const inner = node.parent;
        const property = inner.parent;
        if (
          !webBrowser ||
          !ts.isCallExpression(inner) ||
          inner.expression !== node ||
          inner.arguments.length > 0 ||
          !ts.isPropertyAccessExpression(property) ||
          property.expression !== inner ||
          property.name.text !== "send" ||
          !ts.isCallExpression(property.parent) ||
          property.parent.expression !== property ||
          !property.parent.arguments[0] ||
          !ts.isStringLiteralLike(property.parent.arguments[0])
        ) {
          report(node, "review the browser CDP session or event listener");
        }
      }
      if (!binding && ["vi", "vitest"].includes(node.text) && isUndeclared(node)) {
        report(node, "add an explicit test runner import for the global mock API");
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  if (diagnostics.length > 0) return failure();

  for (const [statement, removed] of browserImports) {
    const named = statement.importClause!.namedBindings as ts.NamedImports;
    const kept = named.elements.filter((element) => !removed.includes(element));
    if (kept.length > 0) replace(named, `{ ${kept.map(textOf).join(", ")} }`);
    else {
      const module = statement.moduleSpecifier;
      const index = edits.findIndex((item) => item.start === module.getStart(tree));
      edits.splice(index, 1);
      // Drop the now-empty import and its own line break.
      const end = statement.getEnd();
      const newline = /^[ \t]*(?:\r?\n)/.exec(source.slice(end))?.[0].length ?? 0;
      edit(statement.getStart(tree), end + newline, "");
    }
  }
  if (browserHelpers.size > 0) {
    const extra: string[] = [];
    const browserExports: string[] = [];
    const helpers: string[] = [];
    for (const [name, local] of browserHelpers) {
      const spec = name === local ? name : `${name} as ${local}`;
      (name === "commands" || name === "page" ? browserExports : helpers).push(spec);
    }
    if (browserExports.length)
      extra.push(`import { ${browserExports.join(", ")} } from "@rstest/browser";`);
    if (helpers.length) {
      const relative = file.split("/").slice(2, -1).length;
      const directory = file.startsWith("apps/web/test/")
        ? "../".repeat(Math.max(0, relative - 1)) || "./"
        : ("../".repeat(relative) || "./") + "test/";
      extra.push(`import { ${helpers.join(", ")} } from "${directory}browserActions";`);
    }
    const insertion = tree.statements.find(ts.isImportDeclaration)?.getStart(tree) ?? 0;
    const newline = source.includes("\r\n") ? "\r\n" : "\n";
    edit(insertion, insertion, extra.join(newline) + newline);
  }

  let result = source;
  let boundary = source.length;
  for (const change of edits.sort((a, b) => b.start - a.start || b.end - a.end)) {
    if (change.end > boundary) {
      diagnostics.push({
        line: lineAt(change.start),
        message: "overlapping rewrites require review",
      });
      return failure();
    }
    result = result.slice(0, change.start) + change.text + result.slice(change.end);
    boundary = change.start;
  }
  return { code: result, diagnostics };
}

const command = Command.make(
  "convert-upstream-test",
  { file: Argument.File("file", { mustExist: true }) },
  ({ file }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const source = yield* fs.readFileString(file);
      const result = convertUpstreamTest(
        path.relative(".", file).split(path.sep).join("/"),
        source,
      );
      if (result.diagnostics.length) {
        for (const { line, message } of result.diagnostics)
          yield* Console.error(`${file}:${line}: ${message}`);
        return yield* Effect.fail("Test conversion needs review");
      }
      const stdio = yield* Stdio.Stdio;
      yield* Stream.make(new TextEncoder().encode(result.code)).pipe(Stream.run(stdio.stdout()));
    }),
).pipe(
  Command.withDescription(
    "Convert one upstream test and write it to stdout. Run from the repository root.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "1.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
