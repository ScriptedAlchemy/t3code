/**
 * Every link access allows reads, so `/mcp` admitting the link's live session is the access check.
 * A plugin read also needs the same release on both machines and a tool declared read-only and for
 * linked environments. It takes one hop. docs/internals/05_remote.md#peer-links has the reasons.
 */
export type LinkedReadRefusal = "further-hop" | "other-operation" | "links-off" | "thread-required";

export const linkedReadRefusal = (read: {
  readonly namesThisEnvironment: boolean;
  /** What this machine serves to links under the tool's name. Undefined when it serves none. */
  readonly served: string | undefined;
  readonly requested: string | undefined;
  readonly linksOn: boolean;
  readonly scope: "environment" | "project" | "thread";
  readonly namesThread: boolean;
}): LinkedReadRefusal | undefined => {
  if (!read.namesThisEnvironment) return "further-hop";
  if (read.served === undefined || read.requested !== read.served) return "other-operation";
  if (!read.linksOn) return "links-off";
  if (read.scope === "thread") return read.namesThread ? undefined : "thread-required";
  return read.scope === "environment" && !read.namesThread ? undefined : "other-operation";
};

export const lendsPeerReads = (caller: {
  /** A linked call, or a thread that a link started. */
  readonly fromLink: boolean;
  readonly inRunningTurn: boolean;
  readonly linksOn: boolean;
}) => !caller.fromLink && caller.inRunningTurn && caller.linksOn;
