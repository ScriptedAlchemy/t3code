# Scripts

Follow [build-npm-launcher.ts](../../scripts/build-npm-launcher.ts).
Use TypeScript on pinned Node, `effect/cli` for arguments and Effect platform services
through `NodeServices` for files, processes and config. Scope resources and export testable
[Effect functions](02_effect-services.md). Guard `NodeRuntime.runMain` with `if (import.meta.main)`.

Exceptions include dependency-free bootstrap shims, workflow helpers in `.github/scripts/*.cjs`
and scenarios run by `e2e`.

## Test commands

Run focused tests from the checkout root with `pnpm exec rs test run <files>`. Use
`pnpm exec rs test run --related <source-files>` when you need import-graph selection.
From a workspace that borrows the root configuration, pass `-c <relative-path>/rstack.config.ts`,
as its own `test` script does.

`rs` is a workspace binary, not a global one. Package scripts call it directly. In a shell, use
`pnpm exec rs`, because a bare `rs` on macOS runs an unrelated system tool.

Use `pnpm --filter <package> run <script>` to run a workspace script. Build dependencies are
explicit in the consuming package's scripts, so invoking a single package also builds its inputs.
