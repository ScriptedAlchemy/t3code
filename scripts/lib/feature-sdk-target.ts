// This module also runs in a relocated SDK before any platform-specific tools load.
interface SdkTarget {
  readonly platform: string;
  readonly arch: string;
  readonly libc?: string | undefined;
}

export function linuxSdkLibc(report: {
  readonly header?: { readonly glibcVersionRuntime?: unknown };
  readonly sharedObjects?: readonly string[];
}) {
  const version = report.header?.glibcVersionRuntime;
  const glibc = typeof version === "string" && version.length > 0;
  const musl = report.sharedObjects?.some((file) =>
    /(?:^|\/)(?:ld-musl-|libc\.musl-)[^/]+\.so\.1$/.test(file),
  );
  if (glibc && !musl) return "glibc";
  if (musl && !glibc) return "musl";
  return undefined;
}

export function currentFeatureSdkTarget({
  platform,
  arch,
}: Pick<SdkTarget, "platform" | "arch">): SdkTarget {
  if (platform !== "linux") return { platform, arch };
  const report = process.report as NodeJS.ProcessReport & { excludeNetwork: boolean };
  if (!report) return { platform, arch };
  const previous = report.excludeNetwork;
  try {
    // Avoid reverse DNS lookups for open sockets while reading loaded libraries.
    report.excludeNetwork = true;
    return { platform, arch, libc: linuxSdkLibc(report.getReport()) };
  } catch {
    return { platform, arch };
  } finally {
    report.excludeNetwork = previous;
  }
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
