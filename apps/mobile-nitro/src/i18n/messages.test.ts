import {
  blockedAddressDetail,
  browserNavigationPolicy,
} from "@t3tools/client-runtime/pluginRuntime/browser";
import { msg, part, plural, select } from "gt-i18n";
import { afterEach, describe, expect, it } from "effect-rstest";

import "../platform/intlPolyfills.ts";
import { applyLanguage, currentFormattingLocale, m } from "./messages.ts";

describe("mobile-nitro i18n (GT v12)", () => {
  afterEach(async () => {
    await applyLanguage("en", []);
  });

  it("renders plain strings, variables, plurals, and selects in English by default", () => {
    expect(m(msg("Cancel"))).toBe("Cancel");
    expect(m(msg`Stop ${{ position: 2 }}`)).toBe("Stop 2");
    expect(
      m(
        msg`${plural({ count: 1 }, { one: part`${{ count: 1 }} item`, other: part`${{ count: 1 }} items` })}`,
      ),
    ).toBe("1 item");
    expect(
      m(
        msg`${plural({ count: 3 }, { one: part`${{ count: 3 }} item`, other: part`${{ count: 3 }} items` })}`,
      ),
    ).toBe("3 items");
    expect(
      m(
        msg`Open ${select({ term: "mr" as "mr" | "cr" | "pr" }, { mr: "merge request", cr: "change request", other: "pull request" })}`,
      ),
    ).toBe("Open merge request");
  });

  it("explains a browser refused for unreadable rules from the shared catalog", async () => {
    const unread = blockedAddressDetail(browserNavigationPolicy(undefined));
    expect(m(unread)).toBe(
      "This environment's browser extension rules could not be read, so no address opens until they are.",
    );
    await applyLanguage("system", ["de-DE"]);
    expect(m(unread)).toBe(
      "Die Regeln der Browsererweiterungen dieser Umgebung konnten nicht gelesen werden. Bis dahin öffnet sich keine Adresse.",
    );
  });

  it("switches to a non-English catalog and resolves both plain and templated messages", async () => {
    await applyLanguage("system", ["de-AT"]);
    expect(currentFormattingLocale()).toBe("de-AT");
    expect(m(msg("Cancel"))).toBe("Abbrechen");
    await applyLanguage("system", ["de-CH"]);
    expect(currentFormattingLocale()).toBe("de-CH");
    expect(m(msg("Cancel"))).toBe("Abbrechen");
    expect(m(msg`#${{ number: 42 }} changes`)).not.toBe("#42 changes");
    await applyLanguage("en", []);
    expect(m(msg("Cancel"))).toBe("Cancel");
  });

  it("shows a settings page with no environment connected in Polish", async () => {
    await applyLanguage("pl", []);
    expect(m(msg("Connect an environment to change its settings."))).not.toBe(
      "Connect an environment to change its settings.",
    );
  });

  it.each(["de", "fr", "ja", "ko", "pl", "pt-BR", "ru", "sv", "zh"])(
    "shows an empty license search in %s",
    async (language) => {
      await applyLanguage(language, []);
      expect(m(msg("No licenses match that search."))).not.toBe("No licenses match that search.");
    },
  );

  it("keeps cached plural answers apart for rules that differ", () => {
    const ask = (rules: Intl.PluralRules) => [1, 2].map((count) => rules.select(count));
    expect(ask(new Intl.PluralRules("en"))).toEqual(["one", "other"]);
    expect(ask(new Intl.PluralRules("en", { type: "ordinal" }))).toEqual(["one", "two"]);
    expect(ask(new Intl.PluralRules("ru"))).toEqual(["one", "few"]);
    expect(new Intl.PluralRules("en", { minimumFractionDigits: 1 }).select(1)).toBe("other");
  });
});
