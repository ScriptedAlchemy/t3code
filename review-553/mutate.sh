#!/bin/bash
# usage: mutate.sh <worktree> <mutant-id>...
B=/fast/projects/review-553-opus; W=$1; shift
TESTS="src/plugins/FeatureProjectRepositories.folder.test.ts src/plugins/FeatureProjectRepositories.worktrees.test.ts src/plugins/FeatureRuntime.projectScope.test.ts src/plugins/FeatureWorkerInvocation.repository.test.ts src/plugins/FeatureOpenPullRequests.test.ts src/plugins/FeatureOpenIssues.test.ts src/plugins/FeatureEvidenceHost.test.ts src/pullRequest/PullRequestService.test.ts src/project/ProjectService.test.ts src/plugins/GenerationWorkspace.test.ts src/plugins/FeatureProjectWorkers.test.ts src/plugins/FeatureProjectWorkers.lifecycle.test.ts src/plugins/featureWorktreeInventory.test.ts src/plugins/FeatureRuntime.tools.test.ts"
for id in "$@"; do
  cd $W && git checkout -q -- . 
  python3 - "$id" <<'PY' || { echo "$id APPLY-FAILED" >> $B/logs/mutants.txt; continue; }
import sys; exec(open("/fast/projects/review-553-opus/probes/mutants.py").read())
f,o,n = M[sys.argv[1]]
s=open(f).read(); assert s.count(o)==1, (sys.argv[1], s.count(o)); open(f,"w").write(s.replace(o,n))
PY
  cd $W/apps/server && $B/run.sh vp test run $TESTS > $B/logs/mut-$id.log 2>&1
  failed=$(grep -E "^\s*(\[31m)?\s*×|FAIL " $B/logs/mut-$id.log | grep -oE "> [^>]+$" | sort -u | head -5 | tr '\n' '|')
  summary=$(grep -E "Tests " $B/logs/mut-$id.log | tail -1 | sed 's/\x1b\[[0-9;]*m//g')
  echo "$id :: $summary :: $failed" >> $B/logs/mutants.txt
done
cd $W && git checkout -q -- .
