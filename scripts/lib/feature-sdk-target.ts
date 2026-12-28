import { detectLinuxLibc } from "@t3tools/shared/linuxLibc";

// This module also runs in a relocated SDK before any platform-specific tools load.
interface SdkTarget {
  readonly platform: string;
  readonly arch: string;
  readonly libc?: string | undefined;
}

export function currentFeatureSdkTarget({
  platform,
  arch,
}: Pick<SdkTarget, "platform" | "arch">): SdkTarget {
  return platform === "linux" ? { platform, arch, libc: detectLinuxLibc() } : { platform, arch };
}

function label({ platform, arch, libc }: SdkTarget) {
  return platform === "linux" || libc !== undefined
    ? `${platform}-${arch}-${libc ?? "unknown"}`
    : `${platform}-${arch}`;
}

export function featureSdkTargetProblem(requested: SdkTarget, actual: SdkTarget) {
  if (
    requested.platform !== actual.platform ||
    requested.arch !== actual.arch ||
    requested.libc !== actual.libc ||
    (actual.platform === "linux"
      ? actual.libc !== "glibc" && actual.libc !== "musl"
      : actual.libc !== undefined)
  ) {
    return `Feature SDK requires ${label(requested)}. Build machine reports ${label(actual)}.`;
  }
  return undefined;
}

export const featureSdkPackageName = (target: SdkTarget) => `@t3tools/feature-sdk-${label(target)}`;
