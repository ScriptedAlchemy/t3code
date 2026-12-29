"""Use the trusted GitHub workflow's commands to check native federation bundles."""

import argparse
import os
import shlex
import subprocess
from pathlib import Path

import yaml

BUNDLE_STEP = "Build the independent remote, selected app, and default app with Hermes"


def run_steps(steps, platform):
    if platform == "android":
        steps = [step for step in steps if step.get("name") == BUNDLE_STEP]
        if len(steps) != 1:
            raise ValueError(f"Expected one step named {BUNDLE_STEP}")
    for step in steps:
        if action := step.get("uses"):
            action = action.split("@", 1)[0]
            if action == "./.github/actions/setup-ci-deps":
                flags = shlex.split(step.get("with", {}).get("install-args", ""))
                subprocess.run(["pnpm", "install", *flags], check=True)
            elif action not in ("actions/checkout", "./.github/actions/drop-checkout-credentials"):
                raise ValueError(f"Unhandled native bundles action {action}")
            continue

        name = step["name"]
        env = os.environ.copy()
        for key, value in step.get("env", {}).items():
            env[key] = platform if value == "${{ matrix.platform }}" else value
        if step.get("if") or step.get("shell", "bash") != "bash" or "${{" in step["run"]:
            raise ValueError(f"Unhandled native bundles step {name}")
        if any("${{" in env[key] for key in step.get("env", {})):
            raise ValueError(f"Unhandled native bundles step expression in {name}")

        print(f"Running {name}", flush=True)
        subprocess.run(
            ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", step["run"]],
            cwd=step.get("working-directory"),
            env=env,
            check=True,
        )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("trusted", type=Path)
    parser.add_argument("base")
    parser.add_argument("phase", choices=["changed", "ios", "android"])
    args = parser.parse_args()
    path = args.trusted / ".github/workflows/native-federation-build.yml"
    workflow = yaml.load(path.read_text(), Loader=yaml.BaseLoader)
    if args.phase == "changed":
        paths = workflow["on"]["pull_request"]["paths"]
        if any(pattern.startswith("!") for pattern in paths):
            raise ValueError("The native bundles trigger uses unsupported path exclusions")
        result = subprocess.run(
            ["git", "diff", "--quiet", "--no-renames", args.base, "HEAD", "--",
             *(f":(glob){pattern}" for pattern in paths)],
            check=False,
        )
        if result.returncode not in (0, 1):
            result.check_returncode()
        print("run" if result.returncode else "skip")
        return
    run_steps(workflow["jobs"]["bundles"]["steps"], args.phase)


if __name__ == "__main__":
    main()
