import type { PreviewNavStatus } from "@t3tools/contracts/preview";
import { expect, it } from "@rstest/core";

import { createPreviewVisitTracker } from "./visitTracker.ts";

type Step = PreviewNavStatus | { readonly submit: string };
const submit = (url: string) => ({ submit: url });
const status =
  (_tag: "Loading" | "Success") =>
  (url: string, id?: number, shownId = id): PreviewNavStatus => ({
    _tag,
    url,
    title: "",
    ...(id === undefined || shownId === undefined ? {} : { navigation: { id, shownId } }),
  });
const loading = status("Loading");
const success = status("Success");

it.each<[string, Step[], string[]]>([
  [
    "a redirect",
    [success("a", 1), submit("b"), loading("b", 2, 1), loading("c", 2, 1), success("c", 2)],
    ["b"],
  ],
  [
    "nothing when the old page navigates before the submitted page is shown",
    [success("a", 1), submit("b"), loading("b", 2, 1), loading("x", 3, 1), success("x", 3)],
    [],
  ],
  [
    "a page that was shown and then moved on",
    [success("a", 1), submit("b"), loading("b", 2, 1), loading("x", 3, 2), success("x", 3)],
    ["b"],
  ],
  [
    "nothing when a redirect back to the open page is stopped",
    [success("a", 1), submit("b"), loading("b", 2, 1), loading("a", 2, 1), success("a", 2, 1)],
    [],
  ],
  [
    "a redirect from a host without navigation ids",
    [success("a"), submit("b"), loading("b"), loading("c"), success("c")],
    ["b"],
  ],
  [
    "nothing for overlapping submissions that were stopped, without navigation ids",
    [success("a"), submit("b"), loading("b"), submit("d"), loading("d"), success("a")],
    [],
  ],
])("saves %s", (_name, steps, saved) => {
  const tracker = createPreviewVisitTracker<{ url: string }>();
  const visits: string[] = [];
  for (const step of steps) {
    if ("submit" in step) tracker.submit({ url: step.submit });
    else {
      const visit = tracker.observe(step);
      if (visit) visits.push(visit.url);
    }
  }
  expect(visits).toEqual(saved);
});
