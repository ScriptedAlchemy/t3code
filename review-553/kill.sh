#!/bin/bash
# usage: kill.sh <worktree> <mutant> <testfile> <pattern>
B=/fast/projects/review-553-opus; W=$1; id=$2; T=$3; P=$4
cd $W && git checkout -q -- . && cp $B/repo/apps/server/src/plugins/review553.probe.test.ts $B/repo/apps/server/src/plugins/FeatureProjectWorkers.test.ts apps/server/src/plugins/
python3 - "$id" <<'PY'
import sys; exec(open("/fast/projects/review-553-opus/probes/mutants.py").read())
f,o,n = M[sys.argv[1]]; s=open(f).read(); assert s.count(o)==1; open(f,"w").write(s.replace(o,n))
PY
cd apps/server && $B/run.sh vp test run $T -t "$P" > $B/logs/kill-$id.log 2>&1
echo "$id [$P] :: $(sed 's/\x1b\[[0-9;]*m//g' $B/logs/kill-$id.log | grep -E '^\s+(✓|×)' | tr -s ' ' | tr '\n' ' ')"
cd $W && git checkout -q -- . && rm -f apps/server/src/plugins/review553.probe.test.ts
