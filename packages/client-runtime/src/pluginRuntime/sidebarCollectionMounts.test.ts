import { beforeAll, describe, expect, it } from "@rstest/core";
import { parseSync } from "oxc-parser";

import { pluginRuntimeRoutes } from "./protocol.ts";

const root = new URL("../../../../", import.meta.url);
let fs: typeof import("node:fs");
beforeAll(async () => {
  fs = await import("node:fs");
});
const exists = (file: string) => fs.existsSync(new URL(file, root));

/** Joins a relative specifier onto a repository path, resolving `.` and `..`. */
function join(from: string, specifier: string): string {
  const parts: string[] = [];
  for (const part of `${from.slice(0, from.lastIndexOf("/"))}/${specifier}`.split("/"))
    if (part === "..") parts.pop();
    else if (part !== "." && part !== "") parts.push(part);
  return parts.join("/");
}

type Node = any;

const parsed = new Map<string, Node>();
const programOf = (file: string): Node => {
  let program = parsed.get(file);
  if (!program) {
    const result = parseSync(file, fs.readFileSync(new URL(file, root), "utf8"), {
      lang: file.endsWith(".tsx") ? "tsx" : file.endsWith(".ts") ? "ts" : "jsx",
      sourceType: "module",
    });
    expect(result.errors.map((error) => `${file}: ${error.message}`)).toEqual([]);
    program = result.program;
    parsed.set(file, program);
  }
  return program;
};

function walk(node: Node, visit: (node: Node) => void) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) return node.forEach((child) => walk(child, visit));
  if (typeof node.type === "string") visit(node);
  for (const [key, value] of Object.entries(node)) if (key !== "parent") walk(value, visit);
}

/** Every platform variant Metro may load for a relative import, so each counts as reachable. */
function resolve(from: string, specifier: string): ReadonlyArray<string> {
  const base = join(from, specifier).replace(/\.(tsx?|jsx?)$/, "");
  const candidates = [base, `${base}/index`].flatMap((stem) =>
    ["", ".ios", ".android", ".native", ".web"].flatMap((platform) =>
      [".tsx", ".ts", ".jsx", ".js"].map((ext) => `${stem}${platform}${ext}`),
    ),
  );
  return candidates.filter(exists);
}

/** Relative modules a file loads at run time: static, re-exported, dynamic and required. */
function runtimeImports(file: string): ReadonlyArray<string> {
  const specifiers: string[] = [];
  walk(programOf(file), (node) => {
    if (node.type === "ImportDeclaration" && node.importKind !== "type")
      specifiers.push(node.source.value);
    else if (
      (node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") &&
      node.source &&
      node.exportKind !== "type"
    )
      specifiers.push(node.source.value);
    else if (node.type === "ImportExpression" && node.source.type === "Literal")
      specifiers.push(node.source.value);
    else if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      node.callee.name === "require" &&
      node.arguments[0]?.type === "Literal"
    )
      specifiers.push(node.arguments[0].value);
  });
  return specifiers
    .filter((specifier) => typeof specifier === "string" && specifier.startsWith("."))
    .flatMap((specifier) => resolve(file, specifier));
}

function reachable(entries: Iterable<string>): ReadonlySet<string> {
  const seen = new Set<string>();
  const pending = [...entries];
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    pending.push(...runtimeImports(file));
  }
  return seen;
}

const unwrap = (node: Node): Node =>
  [
    "ParenthesizedExpression",
    "TSAsExpression",
    "TSSatisfiesExpression",
    "TSNonNullExpression",
  ].includes(node?.type)
    ? unwrap(node.expression)
    : node;

/** The modules and local declaration a name in `file` refers to. */
function binding(file: string, name: string): { files: ReadonlyArray<string>; init?: Node } {
  for (const statement of programOf(file).body) {
    if (statement.type === "ImportDeclaration") {
      for (const specifier of statement.specifiers)
        if (specifier.local.name === name)
          return {
            files: statement.source.value.startsWith(".")
              ? resolve(file, statement.source.value)
              : [],
            init: { importedName: specifier.imported?.name ?? specifier.imported?.value },
          };
    }
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type === "VariableDeclaration")
      for (const declarator of declaration.declarations)
        if (declarator.id.type === "Identifier" && declarator.id.name === name)
          return { files: [file], init: declarator.init };
    if (
      (declaration?.type === "FunctionDeclaration" || declaration?.type === "ClassDeclaration") &&
      declaration.id?.name === name
    )
      return { files: [file] };
  }
  return { files: [] };
}

/** Evaluates the constant expressions placements are written with, failing on anything else. */
function evaluate(file: string, raw: Node): unknown {
  const node = unwrap(raw);
  const fail = () => {
    throw new Error(`${file}:${node.start}: cannot evaluate a ${node.type} placement`);
  };
  switch (node.type) {
    case "Literal":
      return node.value;
    case "TemplateLiteral":
      return node.expressions.length === 0 ? node.quasis[0].value.cooked : fail();
    case "ArrayExpression":
      return node.elements.map((element: Node) => evaluate(file, element));
    case "ObjectExpression":
      return Object.fromEntries(
        node.properties.map((property: Node) => {
          if (property.type !== "Property") fail();
          const key = property.computed
            ? evaluate(file, property.key)
            : (property.key.name ?? property.key.value);
          return [key, evaluate(file, property.value)];
        }),
      );
    case "MemberExpression": {
      const object = evaluate(file, node.object) as Record<string, unknown>;
      const key = node.computed ? evaluate(file, node.property) : node.property.name;
      return object[key as string];
    }
    case "CallExpression":
      // The one helper placement tables are derived with; run the real one.
      return node.callee.type === "Identifier" && node.callee.name === "pluginRuntimeRoutes"
        ? pluginRuntimeRoutes(evaluate(file, node.arguments[0]) as never)
        : fail();
    case "Identifier": {
      const found = binding(file, node.name);
      if (found.init?.importedName) {
        const [target] = found.files;
        if (!target) return fail();
        return evaluate(target, { type: "Identifier", name: found.init.importedName });
      }
      return found.init ? evaluate(found.files[0]!, found.init) : fail();
    }
    default:
      return fail();
  }
}

const jsxName = (name: Node): string =>
  name.type === "JSXMemberExpression"
    ? `${jsxName(name.object)}.${name.property.name}`
    : (name.name ?? "");
const attribute = (element: Node, name: string): Node =>
  element.attributes.find((attr: Node) => attr.type === "JSXAttribute" && attr.name.name === name)
    ?.value;
const attributeExpression = (value: Node): Node =>
  value?.type === "JSXExpressionContainer" ? value.expression : value;

/** Route name → the modules of the screen component each navigator registers for it. */
function routeScreens(files: Iterable<string>): ReadonlyMap<string, ReadonlySet<string>> {
  const routes = new Map<string, Set<string>>();
  const add = (route: string, file: string, component: Node) => {
    if (component?.type !== "Identifier") return;
    const screens = routes.get(route) ?? new Set();
    for (const screen of binding(file, component.name).files) screens.add(screen);
    routes.set(route, screens);
  };
  for (const file of files)
    walk(programOf(file), (node) => {
      // <Stack.Screen name="Route" component={Screen} />
      if (node.type === "JSXOpeningElement" && jsxName(node.name).endsWith(".Screen")) {
        const name = attributeExpression(attribute(node, "name"));
        if (name?.type === "Literal")
          add(name.value, file, attributeExpression(attribute(node, "component")));
      }
      // Route: createNativeStackScreen({ screen: Screen })
      if (
        node.type === "Property" &&
        !node.computed &&
        node.value.type === "CallExpression" &&
        /^create\w*Screen$/.test(node.value.callee.name ?? "")
      ) {
        const screen = node.value.arguments[0]?.properties?.find(
          (property: Node) => property.key?.name === "screen",
        );
        add(node.key.name ?? node.key.value, file, screen?.value);
      }
    });
  return routes;
}

/** Placements each reachable `<SidebarCollectionPages>` mounts; `null` when it names none. */
function mountedPlacements(files: Iterable<string>): ReadonlyArray<unknown> {
  const placements: unknown[] = [];
  for (const file of files)
    walk(programOf(file), (node) => {
      if (node.type !== "JSXOpeningElement" || jsxName(node.name) !== "SidebarCollectionPages")
        return;
      const placement = attributeExpression(attribute(node, "placement"));
      placements.push(placement ? evaluate(file, placement) : null);
    });
  return placements;
}

const APPS = [
  { app: "mobile", entry: "apps/mobile/index.ts", dir: "apps/mobile/src" },
  { app: "mobile-nitro", entry: "apps/mobile-nitro/src/index.tsx", dir: "apps/mobile-nitro/src" },
] as const;

describe("sidebar collection mounts", () => {
  it.each(APPS)(
    "$app mounts every declared sidebar collection placement from production code",
    ({ entry, dir }) => {
      const table = evaluate(
        `${dir}/features/plugins/runtimeRoutes.ts`,
        binding(`${dir}/features/plugins/runtimeRoutes.ts`, "PLUGIN_RUNTIME_PLACEMENTS").init,
      ) as Record<string, ReadonlyArray<string>>;
      const declared = table["sidebar.collection"]!;
      expect(declared.length).toBeGreaterThan(0);
      const app = reachable([entry]);
      const routes = routeScreens(app);
      const unmounted = declared.filter((placement) => {
        // A route's placement mounts under its screen; any other place mounts from the entry.
        const mounts = mountedPlacements(reachable(routes.get(placement) ?? [entry]));
        // A mount naming no placement stands for the app's only one.
        return !mounts.some((mount) =>
          mount === null ? declared.length === 1 : mount === placement,
        );
      });
      expect(unmounted).toEqual([]);
    },
  );
});
