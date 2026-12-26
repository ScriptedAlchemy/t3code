#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ts from "typescript-legacy";

const ROOT = "@t3tools/contracts";

const parse = (file: string, code: string) =>
  ts.createSourceFile(
    file,
    code,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

const isExported = (node: ts.Node) =>
  ts.canHaveModifiers(node) &&
  ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) === true;

const bindingNames = (name: ts.BindingName): string[] =>
  ts.isIdentifier(name)
    ? [name.text]
    : name.elements.flatMap((element) =>
        ts.isOmittedExpression(element) ? [] : bindingNames(element.name),
      );

interface ContractNames {
  /** The module that declares each name. */
  readonly owners: ReadonlyMap<string, string>;
  /** Every `module/name` pair a subpath import can use, re-exports included. */
  readonly exported: ReadonlySet<string>;
}

function contractNames(sources: Readonly<Record<string, string>>): ContractNames {
  const exported = new Set<string>();
  const owners = new Map<string, string>();
  const reexported = new Map<string, string>();
  const stars: Array<{ from: string; to: string }> = [];
  for (const [module, code] of Object.entries(sources)) {
    for (const statement of parse(`${module}.ts`, code).statements) {
      if (ts.isExportDeclaration(statement)) {
        if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
          for (const { name } of statement.exportClause.elements) {
            exported.add(`${module}/${name.text}`);
            (statement.moduleSpecifier ? reexported : owners).set(name.text, module);
          }
        } else if (statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
          const from = statement.moduleSpecifier.text.replace(/^\.\/|\.ts$/g, "");
          stars.push({ from, to: module });
        }
      } else if (!isExported(statement)) {
        continue;
      } else if (ts.isVariableStatement(statement)) {
        for (const { name } of statement.declarationList.declarations) {
          for (const text of bindingNames(name)) owners.set(text, module);
        }
      } else if (
        (ts.isFunctionDeclaration(statement) ||
          ts.isClassDeclaration(statement) ||
          ts.isInterfaceDeclaration(statement) ||
          ts.isTypeAliasDeclaration(statement) ||
          ts.isEnumDeclaration(statement) ||
          ts.isModuleDeclaration(statement)) &&
        statement.name
      ) {
        owners.set(statement.name.text, module);
      }
    }
  }
  for (const [name, module] of owners) exported.add(`${module}/${name}`);
  for (const { from, to } of stars) {
    for (const [name, module] of owners) if (module === from) exported.add(`${to}/${name}`);
  }
  return { owners: new Map([...reexported, ...owners]), exported };
}

/**
 * Splits root imports by declaring module, and moves names that a subpath import looks for in the
 * wrong module, as after merging a branch that keeps them elsewhere. Other uses of the root come
 * back as `review`.
 */
function migrateContractsImports(file: string, code: string, { owners, exported }: ContractNames) {
  const source = parse(file, code);
  const edits: Array<{ start: number; end: number; text: string }> = [];
  const review: string[] = [];
  const report = (node: ts.Node, message: string) =>
    review.push(
      `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1} ${message}`,
    );
  const retarget = (literal: ts.Node, owner: string) =>
    edits.push({
      start: literal.getStart(source),
      end: literal.end,
      text: `"${ROOT}/${owner}"`,
    });
  const ownerFrom = (specifier: string, name: string) => {
    const module = specifier.slice(ROOT.length + 1);
    return module && exported.has(`${module}/${name}`) ? module : owners.get(name);
  };
  const isContracts = (specifier: string) => specifier === ROOT || specifier.startsWith(`${ROOT}/`);
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      isContracts(node.moduleSpecifier.text)
    ) {
      // A lint exemption marks a file that needs the root on purpose.
      if (
        node.getFullText(source).includes("oxlint-disable-next-line eslint/no-restricted-imports")
      )
        return;
      const specifier = node.moduleSpecifier.text;
      const clause = ts.isImportDeclaration(node) ? node.importClause : node;
      const names = ts.isImportDeclaration(node)
        ? node.importClause?.namedBindings
        : node.exportClause;
      if (names && ts.isNamespaceImport(names)) {
        if (specifier !== ROOT) return;
        const members = new Set<string | undefined>();
        const collect = (child: ts.Node): void => {
          if (ts.isIdentifier(child) && child.text === names.name.text && child !== names.name) {
            const { parent } = child;
            if (
              ts.isVariableDeclaration(parent) &&
              parent.initializer === child &&
              ts.isObjectBindingPattern(parent.name)
            ) {
              for (const element of parent.name.elements) {
                members.add(owners.get((element.propertyName ?? element.name).getText(source)));
              }
              return;
            }
            const member =
              ts.isPropertyAccessExpression(parent) && parent.expression === child
                ? parent.name.text
                : ts.isQualifiedName(parent) && parent.left === child
                  ? parent.right.text
                  : undefined;
            members.add(member && owners.get(member));
          }
          ts.forEachChild(child, collect);
        };
        collect(source);
        const [owner] = members;
        if (members.size !== 1 || !owner) {
          report(node, "uses the whole package root");
          return;
        }
        retarget(node.moduleSpecifier, owner);
        return;
      }
      if (!clause || !names || !(ts.isNamedImports(names) || ts.isNamedExports(names))) {
        report(node, "uses the whole package root");
        return;
      }
      const groups = new Map<string, Array<{ text: string; type: boolean }>>();
      for (const element of names.elements) {
        const name = (element.propertyName ?? element.name).text;
        const owner = ownerFrom(specifier, name);
        if (!owner) {
          report(element, `no contracts module declares ${name}`);
          return;
        }
        const group = groups.get(owner) ?? [];
        group.push({
          text: element.propertyName ? `${name} as ${element.name.text}` : name,
          type: clause.isTypeOnly || element.isTypeOnly,
        });
        groups.set(owner, group);
      }
      if (groups.size === 1 && groups.has(specifier.slice(ROOT.length + 1))) return;
      if (/\/[/*]/.test(node.getText(source))) report(node, "lost the comment inside this import");
      const attributes = node.attributes ? ` ${node.attributes.getText(source)}` : "";
      const keyword = ts.isImportDeclaration(node) ? "import" : "export";
      const text = [...groups]
        .sort(([left], [right]) => (left < right ? -1 : 1))
        .map(([owner, group]) => {
          const typeOnly = group.every(({ type }) => type);
          const list = group.map((name) => (name.type && !typeOnly ? "type " : "") + name.text);
          return `${keyword} ${typeOnly ? "type " : ""}{ ${list.join(", ")} } from "${ROOT}/${owner}"${attributes};`;
        })
        .join("\n");
      edits.push({ start: node.getStart(source), end: node.end, text });
      return;
    }
    // const { A } = await import(root), or a mock's requireActual<typeof import(root)>(root).
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer?.getText(source).includes(`"${ROOT}"`)
    ) {
      const modules = new Set(
        node.name.elements.map((element) =>
          owners.get((element.propertyName ?? element.name).getText(source)),
        ),
      );
      const [owner] = modules;
      if (modules.size === 1 && owner) {
        const rewrite = (child: ts.Node): void => {
          if (ts.isStringLiteral(child) && child.text === ROOT) retarget(child, owner);
          ts.forEachChild(child, rewrite);
        };
        rewrite(node.initializer);
        return;
      }
    }
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal) &&
      isContracts(node.argument.literal.text)
    ) {
      const specifier = node.argument.literal.text;
      let first = node.qualifier;
      while (first && ts.isQualifiedName(first)) first = first.left;
      const owner = first && ts.isIdentifier(first) ? ownerFrom(specifier, first.text) : undefined;
      if (owner) {
        retarget(node.argument.literal, owner);
      } else if (specifier === ROOT) report(node, "uses the type of the whole package root");
      node.typeArguments?.forEach(visit);
      return;
    }
    if (ts.isStringLiteralLike(node) && node.text === ROOT) report(node, "names the package root");
    ts.forEachChild(node, visit);
  };
  visit(source);
  let output = code;
  for (const { start, end, text } of edits.sort((left, right) => right.start - left.start)) {
    output = output.slice(0, start) + text + output.slice(end);
  }
  return { code: output, review };
}

const command = Command.make(
  "migrate-contracts-imports",
  {
    contracts: Flag.String("contracts").pipe(Flag.withDefault("packages/contracts/src")),
    files: Argument.String("file").pipe(Argument.atLeast(1)),
  },
  Effect.fn("migrateContractsImports")(function* ({ contracts, files }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sources: Record<string, string> = {};
    for (const name of (yield* fs.readDirectory(contracts)).toSorted()) {
      if (!name.endsWith(".ts") || name.endsWith(".test.ts") || name === "index.ts") continue;
      sources[name.slice(0, -3)] = yield* fs.readFileString(path.join(contracts, name));
    }
    const names = contractNames(sources);
    let changed = 0;
    for (const file of files) {
      const code = yield* fs.readFileString(file);
      if (!code.includes(ROOT)) continue;
      const result = migrateContractsImports(file, code, names);
      yield* Effect.forEach(result.review, (line) => Console.log(line));
      if (result.code === code) continue;
      yield* fs.writeFileString(file, result.code);
      changed += 1;
    }
    yield* Console.log(`Rewrote ${changed} files. Format them before committing.`);
  }),
);

if (import.meta.main) {
  Command.run(command, { version: "1.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
