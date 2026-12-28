// oxlint-disable effecttsgo/node-builtin-import -- uses a disposable Git repository to exercise the real merge index.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect } from "@rstest/core";
import { describe, it } from "effect-rstest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { convertUpstreamTest } from "./convert-upstream-test.ts";
import { mergeUpstreamTests } from "./merge-upstream-tests.ts";

describe("upstream test conversion", () => {
  it("rewrites the runner and mock binding without touching shadowed names, comments, or strings", () => {
    const before = `import { it, vi } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
vi.mock(import("./settings"), async (original) => ({
  ...await original(),
  read: vi.fn(),
}));
// vi.fn()
const source = "vite-plus/test";
function unrelated(vi: { fn(): void }) { vi.fn(); }
`;
    const after = `import { it, rs } from "@rstest/core";
import { it as effectIt } from "effect-rstest";
rs.mock(import("./settings"), () => ({
  ...rs.requireActual<typeof import("./settings")>("./settings"),
  read: rs.fn(),
}));
// vi.fn()
const source = "vite-plus/test";
function unrelated(vi: { fn(): void }) { vi.fn(); }
`;
    const result = convertUpstreamTest("example.test.ts", before);
    expect(result).toEqual({ code: after, diagnostics: [] });
    expect(convertUpstreamTest("example.test.ts", after)).toEqual(result);
  });

  it("renames mock calls that a merge left in a converted file", () => {
    const code = (
      name: string,
      hook: string,
      factory: string,
    ) => `import { afterEach, rs as mocks } from "@rstest/core";
afterEach(() => ${hook});
${name}.mock("./db", ${factory});
const spy = ${name}.fn();
expect({ vi: editor.vi }).toEqual({ vi: 1 });
function command(vi: { fn(): void }) { vi.fn(); }
`;
    const after = code("mocks", "{ mocks.useRealTimers(); }", "() => ({ read: 1 })");
    const result = { code: after, diagnostics: [] };
    const before = code("vi", "vi.useRealTimers()", "async () => ({ read: 1 })");
    expect(convertUpstreamTest("example.test.ts", before)).toEqual(result);
    expect(convertUpstreamTest("example.test.ts", after)).toEqual(result);

    const unsafe = `import { rs } from "@rstest/core";
function scoped(rs: string) { vi.fn(rs); }
setup(vi);
`;
    expect(convertUpstreamTest("example.test.ts", unsafe)).toEqual({
      code: unsafe,
      diagnostics: [
        { line: 2, message: "add an explicit test runner import for the global mock API" },
        { line: 3, message: "review unsupported or indirect use of vi" },
      ],
    });
  });

  it("converts or reports Vitest browser calls that a merge left in a converted file", () => {
    const convert = (code: string) => convertUpstreamTest("apps/web/src/ui.browser.test.ts", code);
    const source = (body: string) => `import { expect } from "@rstest/core";
import { page } from "@rstest/browser";
import { render } from "../test/render";
import { pressKeys } from "../test/browserActions";
const screen = await render(ui);
await pressKeys("{Enter}");
await expect.element(toast).toHaveClass("exact value");
expect(await page.getByRole("row").all()).toHaveLength(1);
expect(registry.element()).toBe(await navigator.locks.query());
${body}`;
    const after = source(`await pressKeys(" ");
await page.keyboard.tab();
await expect.element(screen.getByLabel("clip")).not.toBeAttached();
`);
    const before = source(`await userEvent.keyboard(" ");
await userEvent.tab();
await expect.element(screen.getByLabelText("clip")).not.toBeInTheDocument();
`);
    expect(convert(before)).toEqual({ code: after, diagnostics: [] });
    expect(convert(after)).toEqual({ code: after, diagnostics: [] });

    const element = source('const video = screen.getByLabelText("clip").element();\n');
    expect(convert(element)).toEqual({
      code: element,
      diagnostics: [{ line: 10, message: "review the Rstest locator equivalent for .element()" }],
    });
    const library = `import userEvent from "@testing-library/user-event";
await userEvent.keyboard("a");
`;
    expect(convert(library)).toEqual({ code: library, diagnostics: [] });
  });

  it("uses locator actions and moves the timeout onto the browser matcher", () => {
    const source = `import { expect } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
await userEvent.click(page.getByLabelText("Run"));
await expect.element(page.getByText("Complete"), { timeout: 200 }).toBeInTheDocument();
await expect.element(page.getByRole("status")).toHaveTextContent("");
`;
    const result = convertUpstreamTest("apps/web/src/ui.browser.test.ts", source);
    expect(result).toEqual({
      code: `import { expect } from "@rstest/core";
import { page } from "@rstest/browser";
await page.getByLabel("Run").click();
await expect.element(page.getByText("Complete")).toBeAttached({ timeout: 200 });
await expect.element(page.getByRole("status")).toHaveText("");
`,
      diagnostics: [],
    });
  });

  it("keeps class token checks and reports class shapes without a direct equivalent", () => {
    const convert = (code: string) => convertUpstreamTest("apps/web/src/ui.browser.test.ts", code);
    const source = (module: string, matcher: string) => `import { expect } from "${module}";
await expect.element(toast, { timeout: 200 }).${matcher}("line-clamp-4");
await expect.element(toast).not.${matcher}("line-clamp-4");
`;
    const after = source("@rstest/core", "toContainClass").replace(
      `, { timeout: 200 }).toContainClass("line-clamp-4")`,
      `).toContainClass("line-clamp-4", { timeout: 200 })`,
    );
    expect(convert(source("vite-plus/test", "toHaveClass"))).toEqual({
      code: after,
      diagnostics: [],
    });
    expect(convert(after)).toEqual({ code: after, diagnostics: [] });
    const exact = source("@rstest/core", "toHaveClass");
    expect(convert(exact)).toEqual({ code: exact, diagnostics: [] });

    for (const args of ["", '"a b"', '"a", "b"', "name", "/a/", '"a", { exact: true }']) {
      const code = `import { expect } from "vite-plus/test";
await expect.element(toast).toHaveClass(${args});
`;
      expect(convert(code)).toEqual({
        code,
        diagnostics: [{ line: 2, message: "review browser matcher toHaveClass" }],
      });
    }
  });

  it("reports synchronous-mock and browser cases that require a fixture rewrite", () => {
    const mock = `import { vi } from "vitest";
vi.mock("./db", async () => ({ client: await connect() }));
`;
    const browser = `import { page } from "vite-plus/test/browser";
const elm = page.getByText("hello").element();
`;
    expect(convertUpstreamTest("example.test.ts", mock)).toEqual({
      code: mock,
      diagnostics: [
        { line: 2, message: "await in a synchronous Rstest mock factory needs a manual rewrite" },
      ],
    });
    expect(convertUpstreamTest("apps/web/src/ui.browser.test.ts", browser)).toEqual({
      code: browser,
      diagnostics: [{ line: 2, message: "review the Rstest locator equivalent for .element()" }],
    });
  });

  it("reports computed imports and test runner code inside strings", () => {
    const source = `import { it } from "@effect/vitest";
await import(file);
await import(\`./migrations/\${name}.ts\`);
rule.valid(\`
  import { vi } from "vitest";
\`);
rule.valid(\`\${header} vi.useFakeTimers();\`);
`;
    const computed = "review the computed import(); Rstest needs a module from the test bundle";
    const fixture = "review the Vitest code inside this string";
    expect(convertUpstreamTest("example.test.ts", source)).toEqual({
      code: source,
      diagnostics: [
        { line: 2, message: computed },
        { line: 3, message: computed },
        { line: 4, message: fixture },
        { line: 7, message: fixture },
      ],
    });
  });

  it("keeps literal imports and strings that only name the test runner", () => {
    const body = `await import("./settings");
await import(\`./settings\`);
const command = "node_modules/.bin/vitest run";
const module = "vite-plus/test";
rule.valid('import { rs } from "@rstest/core"; rs.fn();');
`;
    const after = `import { it } from "@rstest/core";\n${body}`;
    const result = { code: after, diagnostics: [] };
    expect(convertUpstreamTest("example.test.ts", `import { it } from "vitest";\n${body}`)).toEqual(
      result,
    );
    expect(convertUpstreamTest("example.test.ts", after)).toEqual(result);
  });
});

describe("upstream test merge", () => {
  it.effect(
    "resolves a converted ancestor and a new test while retaining Git and worktree conflicts",
    () =>
      Effect.gen(function* () {
        const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-upstream-test-merge-"));
        try {
          const git = (...args: string[]) =>
            NodeChildProcess.execFileSync(
              "git",
              ["-c", "core.hooksPath=/dev/null", "-c", "rerere.enabled=false", ...args],
              {
                cwd: root,
                encoding: "utf8",
                stdio: ["ignore", "pipe", "pipe"],
              },
            );
          const write = (file: string, code: string) =>
            NodeFS.writeFileSync(NodePath.join(root, file), code);
          const read = (file: string) => NodeFS.readFileSync(NodePath.join(root, file), "utf8");
          const testSource = (module: string, fixture: string) =>
            `import { it } from "${module}";\nit("${fixture}", () => {});\n`;
          const vitest = "vite-plus/test";
          const rstest = "@rstest/core";
          git("init", "--initial-branch", "fork");
          git("config", "user.name", "Test");
          git("config", "user.email", "test@example.com");
          for (const file of ["clean.test.ts", "edited.test.ts", "overlap.test.ts"])
            write(file, testSource(vitest, "base"));
          const mockSource = (module: string, name: string, last: string) =>
            `import { it, ${name} } from "${module}";\nit("base", () => {});\n${name}.fn();\n\n\n\n${last}`;
          write("stale.test.ts", mockSource(vitest, "vi", ""));
          const browserSource = (module: string, matcher: string, last: string) =>
            `import { expect } from "${module}";\nawait expect.element(toast).not.${matcher}("a");\n\n\n\n${last}`;
          write("class.browser.test.ts", browserSource(vitest, "toHaveClass", ""));
          write("main.ts", "before\n");
          write("package.json", '{"scripts":{"test":"vp test"}}\n');
          git("add", ".");
          git("commit", "-m", "base");
          git("branch", "upstream");

          for (const file of ["clean.test.ts", "edited.test.ts"])
            write(file, testSource(rstest, "base"));
          write("overlap.test.ts", testSource(rstest, "fork"));
          write("stale.test.ts", mockSource(rstest, "rs", ""));
          write("class.browser.test.ts", browserSource(rstest, "toContainClass", ""));
          write("main.ts", "fork\n");
          write("package.json", '{"scripts":{"test":"rs test"}}\n');
          git("commit", "-am", "fork");
          git("switch", "upstream");
          for (const file of [
            "clean.test.ts",
            "edited.test.ts",
            "overlap.test.ts",
            "added.test.ts",
          ]) {
            write(file, testSource(vitest, "updated"));
          }
          write("stale.test.ts", mockSource(vitest, "vi", "vi.spyOn(a, 'b');\n"));
          const addedClass = 'await expect.element(toast).not.toHaveClass("b");\n';
          write("class.browser.test.ts", browserSource(vitest, "toHaveClass", addedClass));
          write("computed.test.ts", testSource(vitest, "computed") + "await import(file);\n");
          write("main.ts", "upstream\n");
          write("package.json", '{"scripts":{"test":"vitest run"}}\n');
          git("add", ".");
          git("commit", "-m", "upstream");
          git("switch", "fork");
          expect(() => git("merge", "--no-commit", "--no-ff", "upstream")).toThrow();
          write("edited.test.ts", "// hand-edited conflict\n");
          const initial = git("ls-files", "--stage");
          const productConflict = read("main.ts");
          const run = (apply: boolean) =>
            mergeUpstreamTests(root, apply).pipe(Effect.provide(NodeServices.layer));

          expect(yield* run(false)).toEqual({ remaining: 2, cleanReview: 2, otherConflicts: 2 });
          expect(git("ls-files", "--stage")).toBe(initial);

          expect(yield* run(true)).toEqual({ remaining: 2, cleanReview: 2, otherConflicts: 2 });
          expect(git("show", ":clean.test.ts")).toBe(testSource(rstest, "updated"));
          expect(git("show", ":added.test.ts")).toBe(testSource(rstest, "updated"));
          expect(git("show", ":stale.test.ts")).toBe(
            mockSource(rstest, "rs", "rs.spyOn(a, 'b');\n"),
          );
          expect(read("class.browser.test.ts")).toContain(addedClass);
          expect(read("computed.test.ts")).toContain(vitest);
          expect(read("edited.test.ts")).toBe("// hand-edited conflict\n");
          expect(read("main.ts")).toBe(productConflict);
          expect(read("overlap.test.ts")).toContain("||||||| converted base");
          expect(read("overlap.test.ts")).not.toContain(vitest);
          expect(git("diff", "--name-only", "--diff-filter=U").trim().split("\n")).toEqual([
            "edited.test.ts",
            "main.ts",
            "overlap.test.ts",
            "package.json",
          ]);
          const final = git("ls-files", "--stage");
          expect(yield* run(true)).toEqual({ remaining: 2, cleanReview: 2, otherConflicts: 2 });
          expect(git("ls-files", "--stage")).toBe(final);
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
  );
});
