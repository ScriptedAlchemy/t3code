import type { SettingsFileFault } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import type * as SchemaIssue from "effect/SchemaIssue";

const isSchemaError = Schema.is(Schema.instanceOf(Schema.SchemaError));

/** Every property name the schema declares, on either side of its transformations. */
function declaredNames(
  ast: SchemaAST.AST,
  names = new Set<PropertyKey>(),
  seen = new Set<SchemaAST.AST>(),
): ReadonlySet<PropertyKey> {
  if (seen.has(ast)) return names;
  seen.add(ast);
  const visit = (next: SchemaAST.AST) => declaredNames(next, names, seen);
  ast.encoding?.forEach((link) => visit(link.to));
  if (SchemaAST.isObjects(ast)) {
    for (const property of ast.propertySignatures) {
      names.add(property.name);
      visit(property.type);
    }
    ast.indexSignatures.forEach((signature) => visit(signature.type));
  } else if (SchemaAST.isArrays(ast)) {
    [...ast.elements, ...ast.rest].forEach(visit);
  } else if (SchemaAST.isUnion(ast)) {
    ast.types.forEach(visit);
  } else if (SchemaAST.isSuspend(ast)) {
    visit(ast.thunk());
  }
  return names;
}

/** The path to the first fault. It stops where a union tried several shapes. */
function faultPath(issue: SchemaIssue.Issue): ReadonlyArray<PropertyKey> {
  switch (issue._tag) {
    case "Pointer":
      return [...issue.path, ...faultPath(issue.issue)];
    case "Filter":
    case "Encoding":
      return faultPath(issue.issue);
    case "Composite":
      return faultPath(issue.issues[0]);
    case "AnyOf":
      return issue.issues.length === 1 ? faultPath(issue.issues[0]!) : [];
    default:
      return [];
  }
}

/**
 * Names the setting a schema rejected without repeating anything from the file. A key the user
 * chose, such as a server or variable name, can itself hold a token, so it reads as `*`.
 */
export function makeSettingsFileFault(schemas: ReadonlyArray<Schema.Top>) {
  let names: ReadonlySet<PropertyKey> | undefined;
  return (error: unknown): SettingsFileFault => {
    const path = isSchemaError(error) ? faultPath(error.issue) : [];
    if (path.length === 0) return { reason: "not-an-object" };
    names ??= new Set(schemas.flatMap((schema) => [...declaredNames(schema.ast)]));
    const known = names;
    return {
      reason: "invalid-setting",
      setting: path
        .map((key) => (typeof key === "number" || known.has(key) ? String(key) : "*"))
        .join("."),
    };
  };
}
