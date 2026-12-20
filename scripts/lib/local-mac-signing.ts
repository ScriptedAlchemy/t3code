import { execFileSync } from "node:child_process";
import { join } from "node:path";

// For local --platform mac --target dir builds only. Reuse the SHA-1 fingerprint
// from `security find-identity -v -p codesigning` across rebuilds. No notarization.
export function signLocalMacApp(app: string, appId: string, fingerprint: string) {
  if (!/^[a-fA-F0-9]{40}$/.test(fingerprint) || !/^[a-zA-Z0-9.-]+$/.test(appId)) {
    throw new Error("Expected a SHA-1 signing identity fingerprint and a valid bundle identifier.");
  }
  const actual = execFileSync(
    "/usr/bin/plutil",
    ["-extract", "CFBundleIdentifier", "raw", join(app, "Contents/Info.plist")],
    { encoding: "utf8" },
  ).trim();
  if (actual !== appId) throw new Error(`Expected bundle identifier ${appId}, got ${actual}.`);

  const requirement = `identifier "${appId}" and certificate leaf = H"${fingerprint}"`;
  execFileSync(
    "/usr/bin/codesign",
    [
      "--force",
      "--sign",
      fingerprint,
      "--preserve-metadata=identifier,entitlements,flags,runtime",
      `-r=designated => ${requirement}`,
      app,
    ],
    { stdio: "inherit" },
  );
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", `-R=${requirement}`, app], {
    stdio: "inherit",
  });
}
