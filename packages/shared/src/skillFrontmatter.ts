import { parse as parseYamlDocument } from "yaml";

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

type SkillFrontmatter =
  | { readonly kind: "missing" }
  | { readonly kind: "malformed" }
  | {
      readonly kind: "parsed";
      readonly name?: string;
      readonly description?: string;
      readonly userInvocationOnly?: boolean;
      readonly userInvocable?: boolean;
      readonly addsSessionHooks?: true;
    };

/** Claude accepts YAML 1.1 booleans that this YAML 1.2 parser leaves as strings or numbers. */
function parseFrontmatterBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    return value === 1 ? true : value === 0 ? false : undefined;
  }
  if (typeof value !== "string") return undefined;
  switch (value.trim().toLowerCase()) {
    case "true":
    case "yes":
    case "on":
    case "y":
      return true;
    case "false":
    case "no":
    case "off":
    case "n":
      return false;
    default:
      return undefined;
  }
}

export function parseSkillFrontmatter(contents: string): SkillFrontmatter {
  const match = FRONTMATTER_PATTERN.exec(contents);
  if (!match) {
    return { kind: "missing" };
  }

  const frontmatter = match[1] ?? "";
  let parsed: unknown;
  try {
    parsed = parseYamlDocument(frontmatter);
  } catch {
    // Repair Claude's accepted ': ' scalars without disturbing comments or YAML structure.
    const repaired = quoteColonPlainScalars(frontmatter);
    try {
      parsed = parseYamlDocument(repaired);
    } catch {
      try {
        parsed = parseYamlDocument(quoteSpecialValues(repaired));
      } catch {
        return { kind: "malformed" };
      }
    }
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { kind: "malformed" };
  }

  const record = parsed as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name.trim() : "";
  const description = typeof record.description === "string" ? record.description.trim() : "";
  return {
    kind: "parsed",
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(parseFrontmatterBoolean(record["disable-model-invocation"]) === true
      ? { userInvocationOnly: true }
      : {}),
    ...(parseFrontmatterBoolean(record["user-invocable"]) === false
      ? { userInvocable: false }
      : {}),
    // Claude ignores hooks written as a list. A forked skill's hooks end with its own agent.
    ...(typeof record.hooks === "object" &&
    record.hooks !== null &&
    !Array.isArray(record.hooks) &&
    Object.keys(record.hooks).length > 0 &&
    record.context !== "fork"
      ? { addsSessionHooks: true }
      : {}),
  };
}

/**
 * Quotes plain `key: value` scalars that contain `': '`, which Claude and agy accept but YAML rejects.
 * Leaves comments, quoted and flow values, block scalars and YAML structure untouched.
 */
export function quoteColonPlainScalars(frontmatter: string): string {
  return frontmatter.replace(
    /^([\w-]+:[ \t]+)([^\r\n]*)/gm,
    (line, prefix: string, value: string) => {
      const comment = value.search(/[ \t]#/);
      const raw = comment === -1 ? value : value.slice(0, comment);
      let scalarEnd = raw.length;
      while (scalarEnd > 0 && (raw[scalarEnd - 1] === " " || raw[scalarEnd - 1] === "\t")) {
        scalarEnd -= 1;
      }
      const scalar = raw.slice(0, scalarEnd);
      if (!/:[ \t]/.test(raw) || /^(?:["'[\]{}|>&*!#%@`]|[-?:](?:[ \t]|$))/.test(scalar)) {
        return line;
      }
      return `${prefix}${JSON.stringify(scalar)}${value.slice(scalarEnd)}`;
    },
  );
}

/**
 * Quotes single-line `key: value` values with YAML special characters that Claude Code accepts.
 * Leaves comments, tags, anchors, aliases, block headers, quotes, and indented lines untouched.
 */
export function quoteSpecialValues(frontmatter: string): string {
  return frontmatter.replace(
    /^([a-zA-Z_-]+:[ \t]+)(\S[^\r\n]*)/gm,
    (line, prefix: string, value: string) => {
      const trimmed = value.trimEnd();
      const isBlock = /^[|>](?:[1-9][+-]?|[+-][1-9]?)?(?:[ \t]+#.*)?$/.test(trimmed);
      const isQuoted = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:[ \t]+#.*)?$/.test(trimmed);
      if (isBlock || isQuoted || /^(?:#|(?:!!?\S*|[&*]\S+)(?:\s|$))/.test(trimmed)) return line;
      const commentIndex = trimmed.search(/[ \t]#/);
      const scalar =
        commentIndex === -1 ? trimmed : trimmed.slice(0, commentIndex).replace(/[ \t]+$/, "");
      if (!/[{}[\]*&#!|>%@`]|:[ \t]/.test(scalar)) return line;
      return `${prefix}${JSON.stringify(scalar)}${trimmed.slice(scalar.length)}`;
    },
  );
}
