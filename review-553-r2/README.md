Review 553 round 2 (local only). Probes and models, not part of CI.

- `review553r2.layouts.probe.test.ts`: copy into apps/server/src/plugins and run on main and on the branch.
  Main lists the project's repository for every layout; the branch drops four of them without projectFolder.
- `review553r2.cost.probe.test.ts`: 126 repositories, 512 worktrees per project, two projects. Same use on main.
- `review-553-generation-access.tla.ts`: GenerationPort recheck/admit with #606's midnight recount.
- `review-553-projects-started.tla.ts`: the projectsStarted barrier.
  Run: `node review-553-r2/tla-run.mjs <model> [SWITCH ...]` from the repository root (uses tla 0.0.22, workers 1).
- `mutants.py`, `mutate.sh`: guards removed one at a time against the plugin suites. `mutants.py` extends
  the previous review's list from `/fast/projects/review-553-opus/probes/mutants.py` (branch `t3/553-review-tests`).
