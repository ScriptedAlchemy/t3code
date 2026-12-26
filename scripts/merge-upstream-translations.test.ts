import { expect, it } from "@rstest/core";

import { mergeCatalogs } from "./merge-upstream-translations.ts";

it("keeps both sides' keys and reports only translations both sides changed", () => {
  const base = { shared: "a", upstreamEdit: ["a"], forkEdit: "a", both: "a", upstreamDropped: "a" };
  const ours = { ...base, forkEdit: "fork", both: "fork", forkOnly: "f" };
  const theirs = { shared: "a", upstreamEdit: ["b"], forkEdit: "a", both: "up", upstreamOnly: "u" };

  expect(mergeCatalogs(base, ours, theirs)).toEqual({
    merged: {
      shared: "a",
      upstreamEdit: ["b"],
      forkEdit: "fork",
      both: "fork",
      upstreamDropped: "a",
      forkOnly: "f",
      upstreamOnly: "u",
    },
    conflicts: ["both"],
  });
});
