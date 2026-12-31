// oxlint-disable effecttsgo/node-builtin-import -- indexes every production import synchronously, as the shared model discovery in ci-changes.cjs does.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "effect-rstest";

import { listModels, modelInputs } from "../.github/scripts/ci-changes.cjs";
import { guards, read, root } from "./tlaModels.ts";

const inRoot = (file: string) => NodePath.join(root, file);

const TEST_ONLY =
  /(\.(test|spec|browser\.test)\.[cm]?tsx?$)|(^|\/)(test|tests|testkit|__tests__|fixtures|testing)\//;
const SOURCE = /\.[cm]?tsx?$/;
const SKIPPED = new Set(["node_modules", "dist", "build", ".turbo", ".expo", "ios", "android"]);
const RULE_SWITCH = /^\s*const [A-Z][A-Z0-9_]*\s*:\s*boolean\s*=\s*(true|false)\s*;/m;

interface ImportClause {
  /** Repository-relative target, or undefined when it does not resolve to a file. */
  readonly target: string | undefined;
  /** Imported name -> local name, values only. */
  readonly names: ReadonlyMap<string, string>;
  /** Local name of `import * as`. */
  readonly namespace: string | undefined;
}

const IMPORT =
  /^\s*import\s+(type\s+)?(?:\*\s+as\s+(\w+)|\{([^}]*)\}|(\w+)(?:\s*,\s*\{([^}]*)\})?)\s+from\s+["']([^"']+)["']/gm;

function importClauses(
  file: string,
  source: string,
  resolve: (from: string, specifier: string) => string | undefined,
): ImportClause[] {
  const clauses: ImportClause[] = [];
  for (const match of source.matchAll(IMPORT)) {
    const [, typeOnly, namespace, braces, defaultName, defaultBraces, specifier] = match;
    if (typeOnly) continue;
    const names = new Map<string, string>();
    for (const part of (braces ?? defaultBraces ?? "").split(",")) {
      const entry = part.trim();
      if (!entry || entry.startsWith("type ")) continue;
      const [imported, local] = entry.split(/\s+as\s+/);
      names.set(imported!.trim(), (local ?? imported)!.trim());
    }
    if (defaultName) names.set("default", defaultName);
    clauses.push({ target: resolve(file, specifier!), names, namespace });
  }
  return clauses;
}

function stripImports(source: string) {
  return source.replace(IMPORT, "");
}

// A name read on its own or spread (`...name`), never as another value's property (`value.name`).
const NOT_A_PROPERTY = "(?<![\\w$]|(?<!\\.\\.)\\.)";

const uses = (source: string, local: string) =>
  new RegExp(`${NOT_A_PROPERTY}${local.replace(/\$/g, "\\$")}(?![\\w$])`).test(
    stripImports(source),
  );

/**
 * Why a model does not exercise production code, if it does not. `importers` lists the
 * production files that import a target, with the names each one uses from it.
 */
export function productionImportProblems(input: {
  readonly model: string;
  readonly source: string;
  readonly clauses: ReadonlyArray<ImportClause>;
  readonly usedByProduction: (target: string, name: string) => boolean;
}): string[] {
  const problems: string[] = [];
  const production = input.clauses.filter(
    (clause): clause is ImportClause & { target: string } =>
      clause.target !== undefined &&
      !clause.target.endsWith(".tla.ts") &&
      !TEST_ONLY.test(clause.target) &&
      (clause.names.size > 0 || clause.namespace !== undefined),
  );
  if (production.length === 0) problems.push(`${input.model} imports no production code`);
  for (const clause of input.clauses) {
    if (clause.target === undefined) continue;
    if (TEST_ONLY.test(clause.target) || clause.target.endsWith(".tla.ts")) {
      problems.push(`${input.model} imports ${clause.target}, which is not production code`);
    }
  }
  for (const clause of production) {
    const used = clause.namespace
      ? [
          ...new Set(
            [
              ...stripImports(input.source).matchAll(
                new RegExp(`${NOT_A_PROPERTY}${clause.namespace}\\.(\\w+)`, "g"),
              ),
            ].map((match) => match[1]!),
          ),
        ]
      : [];
    if (clause.namespace && used.length === 0) {
      problems.push(`${input.model} never uses ${clause.namespace} from ${clause.target}`);
    }
    const names: Array<readonly [string, string]> = [
      ...clause.names,
      ...used.map((name) => [name, `${clause.namespace}.${name}`] as const),
    ];
    for (const [imported, local] of names) {
      if (!clause.namespace && !uses(input.source, local)) {
        problems.push(`${input.model} never uses ${imported} from ${clause.target}`);
      }
      // Data such as a package manifest is read by tools, not imported by code.
      if (!clause.target.endsWith(".json") && !input.usedByProduction(clause.target, imported)) {
        problems.push(`${imported} from ${clause.target} is not used by production code`);
      }
    }
  }
  if (RULE_SWITCH.test(input.source)) {
    problems.push(`${input.model} keeps its own rule switch; break the production rule instead`);
  }
  return problems;
}

function workspaceExports() {
  const packages = new Map<string, { dir: string; exports: Record<string, unknown> }>();
  for (const top of ["apps", "packages"]) {
    for (const name of NodeFS.readdirSync(inRoot(top))) {
      const manifest = inRoot(`${top}/${name}/package.json`);
      if (!NodeFS.existsSync(manifest)) continue;
      const json = JSON.parse(NodeFS.readFileSync(manifest, "utf8"));
      packages.set(json.name, { dir: `${top}/${name}`, exports: json.exports ?? {} });
    }
  }
  return packages;
}

function makeResolver() {
  const packages = workspaceExports();
  const existing = (file: string) => {
    for (const candidate of [file, `${file}.ts`, `${file}.tsx`, `${file}/index.ts`]) {
      if (NodeFS.existsSync(inRoot(candidate)) && NodeFS.statSync(inRoot(candidate)).isFile()) {
        return candidate;
      }
    }
    return undefined;
  };
  return (from: string, specifier: string): string | undefined => {
    if (specifier.startsWith(".")) {
      return existing(
        NodePath.posix.normalize(NodePath.posix.join(NodePath.posix.dirname(from), specifier)),
      );
    }
    const match = /^(@t3tools\/[^/]+)(\/.*)?$/.exec(specifier);
    const pkg = match && packages.get(match[1]!);
    if (!pkg) return undefined;
    const entry = pkg.exports[`.${match[2] ?? ""}`];
    const target =
      typeof entry === "string"
        ? entry
        : entry && typeof entry === "object"
          ? ((entry as Record<string, unknown>).import ??
            (entry as Record<string, unknown>).default ??
            (entry as Record<string, unknown>).types)
          : undefined;
    return typeof target === "string"
      ? existing(NodePath.posix.join(pkg.dir, target))
      : existing(NodePath.posix.join(pkg.dir, "src", match[2] ?? "index"));
  };
}

function productionSources() {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of NodeFS.readdirSync(inRoot(dir), { withFileTypes: true })) {
      if (entry.name.startsWith(".") || SKIPPED.has(entry.name)) continue;
      const file = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(file);
      else if (
        SOURCE.test(entry.name) &&
        !entry.name.endsWith(".tla.ts") &&
        !TEST_ONLY.test(file)
      ) {
        files.push(file);
      }
    }
  };
  for (const top of ["apps", "packages", "scripts"]) walk(top);
  return files;
}

function productionUse() {
  const resolve = makeResolver();
  const index = new Map<string, Set<string>>();
  for (const file of productionSources()) {
    const source = NodeFS.readFileSync(inRoot(file), "utf8");
    if (!source.includes("import")) continue;
    for (const clause of importClauses(file, source, resolve)) {
      if (clause.target === undefined) continue;
      const names = index.get(clause.target) ?? new Set<string>();
      for (const [imported, local] of clause.names) if (uses(source, local)) names.add(imported);
      if (clause.namespace) {
        for (const match of stripImports(source).matchAll(
          new RegExp(`${NOT_A_PROPERTY}${clause.namespace}\\.(\\w+)`, "g"),
        )) {
          names.add(match[1]!);
        }
      }
      index.set(clause.target, names);
    }
  }
  return {
    resolve,
    usedByProduction: (target: string, name: string) => index.get(target)?.has(name) === true,
  };
}

const models = listModels();
const inputs = modelInputs();

describe("models import production code", () => {
  const { resolve, usedByProduction } = productionUse();

  it.each(models)("%s exercises production code", (model) => {
    const source = read(model);
    expect(
      productionImportProblems({
        model,
        source,
        clauses: importClauses(model, source, resolve),
        usedByProduction,
      }),
    ).toEqual([]);
  });

  it("every model has a guard, and every guard breaks production code the model loads", () => {
    expect(models.filter((model) => !guards.some((guard) => guard.model === model))).toEqual([]);
    for (const guard of guards) {
      expect(models, guard.model).toContain(guard.model);
      for (const [file, from] of guard.edits) {
        expect(file.endsWith(".tla.ts"), `${guard.model} edits a model`).toBe(false);
        expect(inputs.has(file), `${guard.model} does not load ${file}`).toBe(true);
        expect(read(file).split(from).length - 1, `${file}: ${from}`).toBe(1);
      }
    }
  });

  it("rejects models that do not exercise production code", () => {
    const clause = (target: string | undefined, ...names: string[]): ImportClause => ({
      target,
      names: new Map(names.map((name) => [name, name])),
      namespace: undefined,
    });
    const problems = (source: string, clauses: ImportClause[], production = true) =>
      productionImportProblems({
        model: "tla/x.tla.ts",
        source,
        clauses,
        usedByProduction: () => production,
      });
    const body = "export function step() { decide(); }\n";
    expect(problems(body, [clause("apps/server/src/rule.ts", "decide")])).toEqual([]);
    // Spread calls count; a property of the same name does not.
    expect(
      problems("export const step = () => [...decide()];\n", [
        clause("apps/server/src/rule.ts", "decide"),
      ]),
    ).toEqual([]);
    expect(
      problems("export const step = (x) => x.decide();\n", [
        clause("apps/server/src/rule.ts", "decide"),
      ]),
    ).toEqual(["tla/x.tla.ts never uses decide from apps/server/src/rule.ts"]);
    // A shipped manifest is production data; the model must still read it.
    expect(
      problems(
        "export const step = () => manifest.scripts.build;\n",
        [
          {
            target: "apps/server/package.json",
            names: new Map([["default", "manifest"]]),
            namespace: undefined,
          },
        ],
        false,
      ),
    ).toEqual([]);
    expect(
      problems("let n = 0;\n", [
        {
          target: "apps/server/package.json",
          names: new Map([["default", "manifest"]]),
          namespace: undefined,
        },
      ]),
    ).toEqual(["tla/x.tla.ts never uses default from apps/server/package.json"]);
    // Nothing imported.
    expect(problems("let n = 0;\nexport const ok = () => n >= 0;\n", [])).toEqual([
      "tla/x.tla.ts imports no production code",
    ]);
    // A dummy import the model never calls.
    expect(problems("let n = 0;\n", [clause("apps/server/src/rule.ts", "decide")])).toEqual([
      "tla/x.tla.ts never uses decide from apps/server/src/rule.ts",
    ]);
    // A helper no shipped code calls.
    expect(problems(body, [clause("apps/server/src/rule.ts", "decide")], false)).toEqual([
      "decide from apps/server/src/rule.ts is not used by production code",
    ]);
    // A test-only replica.
    expect(problems(body, [clause("apps/server/src/rule.test.ts", "decide")])).toEqual([
      "tla/x.tla.ts imports no production code",
      "tla/x.tla.ts imports apps/server/src/rule.test.ts, which is not production code",
    ]);
    // The model keeps the rule itself.
    expect(
      problems(`const CHECKS: boolean = true;\n${body}`, [
        clause("apps/server/src/rule.ts", "decide"),
      ]),
    ).toEqual(["tla/x.tla.ts keeps its own rule switch; break the production rule instead"]);
  });

  it("selects the model check for a model and the production code it loads", async () => {
    const { decide, readWorkspace } = await import("../.github/scripts/ci-changes.cjs");
    const packages = readWorkspace();
    const selected = (file: string) =>
      decide([file], packages, false, inputs).affected.includes("@t3tools/scripts");
    for (const guard of guards) {
      expect(selected(guard.model), guard.model).toBe(true);
      for (const [file] of guard.edits) expect(selected(file), file).toBe(true);
    }
    // A package the model check does not read.
    expect(selected("apps/mobile-nitro/src/unrelated.ts")).toBe(false);
  });
});
