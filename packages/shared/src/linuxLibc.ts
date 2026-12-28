// The feature SDK bundles this module and runs it before its dependencies load, so import nothing.
export function classifyLinuxLibc(report: {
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

/** The running libc, or undefined when the process report has no evidence or conflicting evidence. */
export function detectLinuxLibc() {
  // On Windows, building a report can corrupt the heap (nodejs/node#67133).
  // oxlint-disable-next-line t3code/no-global-process-runtime -- The SDK runs this without an Effect runtime.
  if (process.platform !== "linux") return undefined;
  const report = process.report as (NodeJS.ProcessReport & { excludeNetwork: boolean }) | undefined;
  if (!report) return undefined;
  const previous = report.excludeNetwork;
  try {
    // Avoid reverse DNS lookups for open sockets while reading loaded libraries.
    report.excludeNetwork = true;
    return classifyLinuxLibc(report.getReport());
  } catch {
    return undefined;
  } finally {
    report.excludeNetwork = previous;
  }
}
