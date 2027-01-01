import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";

import { assert, it } from "@rstest/core";

import { devAppPattern } from "./dev-app-cleanup.ts";
import { makeDevelopmentEnvironmentScript } from "./electron-launcher.mjs";

it
  // oxlint-disable-next-line t3code/no-global-process-runtime -- POSIX grep is unavailable on Windows.
  .skipIf(NodeOS.platform() === "win32")
  .each([
    "/tmp/t3-feature.one/apps/desktop",
    "/tmp/t3-feature.one [two](three)+?^${four}|back\\slash*/apps/desktop",
  ])("dev cleanup matches only the literal root argument: %s", (desktopDir) => {
  const pattern = devAppPattern(desktopDir);
  const flag = `--t3code-dev-root=${desktopDir}`;
  const argvCases = [
    [flag],
    [flag, "main.cjs"],
    [flag.replace(".one", "Xone")],
    [`${flag}-two`],
    [`prefix${flag}`],
    [`--t3code-dev-root=/other${desktopDir}`],
  ];
  // Exercise the same POSIX ERE as pgrep without depending on the live process table.
  const commands = argvCases.map((args) => ["electron", ...args].join(" "));
  const result = NodeChildProcess.spawnSync("grep", ["-E", "-e", pattern], {
    input: commands.join("\n") + "\n",
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trimEnd().split("\n"), commands.slice(0, 2));
});

it("dev environment script carries the desktop user data override into link cold starts", () => {
  const script = makeDevelopmentEnvironmentScript({
    VITE_DEV_SERVER_URL: "http://127.0.0.1:5733",
    T3CODE_DESKTOP_USER_DATA_DIR: "/tmp/side-by-side-profile",
  });
  assert.include(
    script,
    `if [ -z "\${T3CODE_DESKTOP_USER_DATA_DIR:-}" ]; then export T3CODE_DESKTOP_USER_DATA_DIR='/tmp/side-by-side-profile'; fi`,
  );
});
