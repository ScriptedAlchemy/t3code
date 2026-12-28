import { classifyLinuxLibc } from "@t3tools/shared/linuxLibc";
import { expect, it } from "effect-rstest";

import { featureSdkPackageName, featureSdkTargetProblem } from "./feature-sdk-target.ts";

it("separates Linux SDKs for the same CPU and refuses missing or conflicting evidence", () => {
  const linux = { platform: "linux", arch: "x64" };
  const header = { glibcVersionRuntime: "2.39" };
  const sharedObjects = ["/lib/ld-musl-x86_64.so.1"];
  const gnu = { ...linux, libc: classifyLinuxLibc({ header }) };
  const musl = { ...linux, libc: classifyLinuxLibc({ sharedObjects }) };
  expect(featureSdkPackageName(gnu)).toBe("@t3tools/feature-sdk-linux-x64-glibc");
  expect(featureSdkPackageName(musl)).toBe("@t3tools/feature-sdk-linux-x64-musl");
  expect(featureSdkTargetProblem(gnu, gnu)).toBeUndefined();
  expect(featureSdkTargetProblem(musl, musl)).toBeUndefined();
  expect(featureSdkTargetProblem(gnu, musl)).toMatch(/linux-x64-glibc.*linux-x64-musl/);
  expect(featureSdkTargetProblem(linux, musl)).toMatch(/unknown.*musl/);
  expect(featureSdkTargetProblem(gnu, linux)).toMatch(/glibc.*unknown/);
  expect(featureSdkTargetProblem(linux, linux)).toBeDefined();
  expect(classifyLinuxLibc({ header, sharedObjects })).toBeUndefined();
  expect(classifyLinuxLibc({ sharedObjects: ["libstdc++.so.6"] })).toBeUndefined();
});

it.each(["darwin", "win32"])("keeps the %s SDK independent of Linux libc", (platform) => {
  const target = { platform, arch: "arm64" };
  expect(featureSdkPackageName(target)).toBe(`@t3tools/feature-sdk-${platform}-arm64`);
  expect(featureSdkTargetProblem(target, target)).toBeUndefined();
  expect(featureSdkTargetProblem({ ...target, libc: "musl" }, target)).toBeDefined();
});
