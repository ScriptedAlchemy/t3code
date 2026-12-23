#!/bin/bash
# usage: mutate.sh <worktree> <mutant-id>...
B=/fast/projects/review-553-r2; W=$1; shift
TESTS="$(cat $B/logs/G1.files) $(cat $B/logs/G2.files) $(cat $B/logs/G3.files) src/plugins/FeatureCheckoutIdentity.test.ts"
for id in "$@"; do
  cd $W && git checkout -q -- apps packages
  python3 - "$id" <<'PY' || { echo "$id APPLY-FAILED" >> $B/logs/mutants.txt; continue; }
import sys; exec(open("/fast/projects/review-553-r2/probes/mutants.py").read())
f,o,n = M[sys.argv[1]]
s=open(f).read(); assert s.count(o)==1, (sys.argv[1], s.count(o)); open(f,"w").write(s.replace(o,n))
PY
  cd $W/apps/server && $B/run.sh vp test run $TESTS > $B/logs/mut-$id.log 2>&1
  failed=$(sed 's/\x1b\[[0-9;]*m//g' $B/logs/mut-$id.log | grep -E "^\s+×" | sed 's/^\s*×\s*//' | sort -u | head -4 | tr '\n' '|')
  summary=$(sed 's/\x1b\[[0-9;]*m//g' $B/logs/mut-$id.log | grep -E "^\s+Tests " | tail -1)
  echo "$id :: $summary :: $failed" >> $B/logs/mutants.txt
done
cd $W && git checkout -q -- apps packages
