import { describe, expect, it } from "vite-plus/test";

import {
  type DraftVersion,
  lineOf,
  nextStep,
  replacedBy,
  type ShownDraft,
  versionToOffer,
  versionToOpen,
  visibleDraftVersions,
} from "./composerDraftRules";

const version = (
  id: string,
  savedAt: number,
  more: Partial<DraftVersion<string>> = {},
): DraftVersion<string> => ({
  id,
  draftKey: "thread",
  savedAt,
  startedAt: savedAt,
  replaces: [],
  content: id,
  ...more,
});
const ids = (versions: ReadonlyArray<DraftVersion>) => versions.map(({ id }) => id);

describe("the versions a user can see", () => {
  it("are those of the draft that no other one replaces, newest first", () => {
    const versions = [
      version("replaced", 1),
      version("newer", 3, { replaces: ["replaced"] }),
      version("other", 2),
      version("elsewhere", 4, { draftKey: "another thread" }),
    ];
    expect(ids(visibleDraftVersions(versions, "thread"))).toEqual(["newer", "other"]);
  });

  // Saved S, then X. The page died before it removed S. X was then replaced by Y.
  it("never show an older text again that a crash left behind", () => {
    const s = version("S", 1);
    const x = version("X", 2, { replaces: replacedBy([s], ["S"], "X") });
    const y = version("Y", 3, { replaces: replacedBy([s, x], ["X"], "Y") });
    expect(y.replaces).toEqual(["S", "X"]);
    expect(ids(visibleDraftVersions([s, y], "thread"))).toEqual(["Y"]);
    // A send removes them in this order, so that no step in between shows S.
    expect(lineOf([s, y], "Y")).toEqual(["S", "Y"]);
  });
});

describe("the version for an empty composer", () => {
  const visible = [version("sending", 5, { sending: true }), version("new", 4), version("old", 2)];
  it.each([
    ["the newest in a new tab", undefined, "new"],
    ["its own in a reloaded tab", "old", "old"],
    ["its own while that is being sent", "sending", "sending"],
    ["only what was started after it was emptied", 3, "new"],
    ["none after a send, so that a second Enter sends nothing", 4, undefined],
  ])("is %s", (_name, own, expected) => {
    expect(versionToOpen(visible, own)?.id).toBe(expected);
  });
});

it("the card offers the newest version that is not shown, and a stuck send after a while", () => {
  const visible = [
    version("sending", 1_000, { sending: true }),
    version("b", 900),
    version("a", 800),
  ];
  expect(versionToOffer(visible, "b", 1_000)?.id).toBe("a");
  expect(versionToOffer(visible, null, 1_000)?.id).toBe("b");
  expect(versionToOffer(visible, "b", 100_000)?.id).toBe("sending");
  expect(versionToOffer([version("a", 1)], "a", 1)).toBeUndefined();
});

describe("what a page does with a draft", () => {
  const step = (
    shown: ShownDraft<string>,
    content: string | undefined,
    visible: ReadonlyArray<DraftVersion<string>>,
    isBeingSent = false,
  ) => {
    // An upload that finished adds "+" and is nothing the user wrote.
    const written = (text: string | undefined) => (text ?? "").replace("+", "");
    const next = nextStep({ shown, content, visible, isBeingSent, written });
    return next.type === "show" ? `show ${next.version?.id ?? "nothing"}` : next.type;
  };
  const mine = { id: "v1", content: "text" };
  const v1 = version("v1", 1);
  it.each<[string, Parameters<typeof step>, string]>([
    ["nothing when nothing changed", [mine, "text", [v1]], "none"],
    ["saves the user's change", [mine, "text, more", [v1]], "save"],
    ["saves it also when its version is gone", [mine, "text, more", []], "save"],
    ["saves a finished upload", [mine, "text+", [v1]], "save"],
    ["does not bring text back for an upload", [mine, "text+", []], "show nothing"],
    ["removes what the user cleared", [mine, undefined, [v1]], "remove"],
    ["lets go of what was sent elsewhere", [mine, "text", []], "show nothing"],
    ["follows its own text", [mine, "text", [version("v2", 2, { replaces: ["v1"] })]], "show v2"],
    ["does not follow another text", [mine, "text", [version("v2", 2), v1]], "none"],
    [
      "does not show what is being sent elsewhere",
      [mine, "text", [version("v2", 2, { replaces: ["v1"], sending: true })]],
      "show nothing",
    ],
    ["shows the newest in an unused composer", [{ id: null }, undefined, [v1]], "show v1"],
    ["stays empty after a send", [{ id: null, emptiedAt: 1 }, undefined, [v1]], "none"],
    ["marks its own text as being sent", [mine, "text", [v1], true], "save"],
    ["keeps it until it was sent", [{ ...mine, sending: true }, "text", [v1], true], "none"],
  ])("%s", (_name, input, expected) => {
    expect(step(...input)).toBe(expected);
  });
});
