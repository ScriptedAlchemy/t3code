import { expect, it } from "vite-plus/test";

import { looksLikeAnotherName, visibleText } from "./displayText.ts";

it("leaves out what nobody can see", () => {
  // Zero-width space, word joiner, soft hyphen, Hangul fillers, a right-to-left override, a tag.
  for (const hidden of ["\u200b", "\u2060", "\u00ad", "\u3164", "\u115f", "\u202e", "\u{e0041}"])
    expect(visibleText(`Ac${hidden}me`)).toBe("Acme");
  for (const separator of ["\u2028", "\u2029", "\n", "\u00a0 "])
    expect(visibleText(`Acme${separator}Labs`)).toBe("Acme Labs");
  expect(visibleText("Zoë 日本語 العربية")).toBe("Zoë 日本語 العربية");
});

it("notices names that can pass for another one", () => {
  for (const name of ["Аcme", "Acme Lаbs", "T3 Соde", "асе", "ΑΒΝ", "Αcme"])
    expect([name, looksLikeAnotherName(name)]).toEqual([name, true]);
  for (const name of [
    "Acme Labs",
    "Яндекс",
    "Яндекс Cloud",
    "Ελληνικά",
    "日本語 Tools",
    "Zoë",
    "v2.0",
  ])
    expect([name, looksLikeAnotherName(name)]).toEqual([name, false]);
});
