import {
  SecretProviderId,
  SecretProviderKind,
  SecretRequestError,
  ThreadId,
  TurnItemId,
  type SecretProviderDescriptor,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  configuredSecretSources,
  secretProviderCatalog,
  secretRequestAnswerInput,
  secretRequestDisplay,
  secretRequestFailureMessage,
  secretRequestLink,
  secretRequestPrivacyNote,
  secretRequestReference,
  secretRequestReasonParts,
  secretRequestSources,
} from "./secretRequest.ts";

describe("secretRequestDisplay", () => {
  it("never offers the form for a request inherited from another thread", () => {
    expect(secretRequestDisplay({ secretStatus: "pending" }, "inherited")).toEqual({
      kind: "pending-elsewhere",
      label: "Waiting for an answer in the original thread",
    });
    expect(secretRequestDisplay({ secretStatus: "saved" }, "inherited")).toMatchObject({
      outcome: "saved",
    });
    expect(
      secretRequestDisplay({ secretStatus: "saved", browserUse: {} as never }, "local"),
    ).toMatchObject({ label: "Approved for one browser fill" });
  });

  it("says why a saved request can no longer be used, so the user knows to ask again", () => {
    expect(secretRequestDisplay({ secretStatus: "cancelled", secretEnd: "used" }, "local")).toEqual(
      { kind: "ended", end: "used", label: "Used by the agent" },
    );
    expect(
      secretRequestDisplay({ secretStatus: "cancelled", secretEnd: "expired" }, "local"),
    ).toEqual({ kind: "ended", end: "expired", label: "Expired. Ask again for a fresh one" });
    expect(
      secretRequestDisplay({ secretStatus: "cancelled", secretEnd: "revoked" }, "local"),
    ).toEqual({ kind: "ended", end: "revoked", label: "Revoked. Ask again for a fresh one" });
    // A card closed before it was answered keeps the plain "ended" copy.
    expect(secretRequestDisplay({ secretStatus: "cancelled" }, "local")).toEqual({
      kind: "answered",
      outcome: "ended",
      label: "Request ended",
    });
  });
});

describe("secretRequestAnswerInput", () => {
  const single = { id: "item", threadId: "thread", label: "Token" } as const;
  const login = {
    ...single,
    delivery: "file",
    fields: [
      { name: "email", label: "Email", secret: false },
      { name: "password", label: "Password" },
      { name: "host", label: "Host", optional: true },
    ],
  } as const;
  const ids = { threadId: "thread", turnItemId: "item" };

  it("answers a single request with its trimmed secret", () => {
    expect(
      secretRequestAnswerInput(single as never, { type: "save", values: { "": " t " } }),
    ).toEqual({ ...ids, answer: { type: "save", secret: "t" } });
    expect(secretRequestAnswerInput(single as never, { type: "save", values: { "": " " } })).toBe(
      null,
    );
  });

  it("answers a fields request once every required field has a value, keyed by name", () => {
    expect(
      secretRequestAnswerInput(login as never, {
        type: "save",
        values: { email: "a@acme.dev ", password: "pw" },
      }),
    ).toEqual({
      ...ids,
      answer: { type: "save", values: { email: "a@acme.dev", password: "pw" } },
    });
    expect(
      secretRequestAnswerInput(login as never, { type: "save", values: { email: "a@acme.dev" } }),
    ).toBe(null);
    expect(
      secretRequestAnswerInput(login as never, {
        type: "save",
        values: { email: "a", password: "pw", host: "h:1" },
      })?.answer,
    ).toEqual({ type: "save", values: { email: "a", password: "pw", host: "h:1" } });
    // An unset field named like an Object.prototype member is empty, not that member.
    const named = { ...single, fields: [{ name: "constructor", label: "Key" }] } as const;
    expect(secretRequestAnswerInput(named as never, { type: "save", values: {} })).toBe(null);
  });
});

describe("secretRequestPrivacyNote", () => {
  it("does not promise to hide a value that the agent's commands can read", () => {
    expect(secretRequestPrivacyNote({})).toBe("Stored securely, never shown to the agent");
    expect(secretRequestPrivacyNote({ delivery: "file" })).not.toContain("never shown");
    const browser = secretRequestPrivacyNote({ browserUse: {} as never });
    expect(browser).toContain("without submitting");
    expect(browser).toContain("website receives");
    expect(browser).not.toContain("Stored securely");
  });
});

describe("secretRequestLink", () => {
  it.each([
    [
      "Open this link and sign in: https://a.dev/x?s=1. Then paste the code.",
      "https://a.dev/x?s=1",
    ],
    ["Open [https://a.dev/x?s=1](https://a.dev/x?s=1) and sign in.", "https://a.dev/x?s=1"],
    ["Open **https://a.dev/x?s=1** and sign in.", "https://a.dev/x?s=1"],
    ["Open https://a.dev or https://b.dev.", undefined],
    ["Open [https://a.dev](https://b.dev).", undefined],
    ["Paste the code the CLI printed.", undefined],
  ])("finds the one link in a reason: %s", (reason, href) => {
    expect(secretRequestLink({ reason })?.href).toBe(href);
  });
});

describe("secretRequestReasonParts", () => {
  it("keeps balanced parentheses in the link and the trailing punctuation in the reason", () => {
    const url = "https://a.dev/page_(keys)";
    const after = ")".repeat(32_000) + ".";
    expect(secretRequestReasonParts({ url, reason: "Open " + url + after })).toEqual({
      before: "Open ",
      link: { href: url, host: "a.dev" },
      after,
    });
  });

  it("uses the original span when the host or root path normalizes", () => {
    expect(secretRequestReasonParts({ reason: "Go to https://A.dev?state=abc." })).toEqual({
      before: "Go to ",
      link: { href: "https://a.dev/?state=abc", host: "a.dev" },
      after: ".",
    });
    expect(
      secretRequestReasonParts({
        url: "https://a.dev/keys",
        reason:
          "Skip https://a.dev/keys_ and https://a.dev/keys/ for [https://a.dev/keys](https://a.dev/keys).",
      }),
    ).toMatchObject({
      before: "Skip https://a.dev/keys_ and https://a.dev/keys/ for ",
      after: ".",
    });
  });

  it("shows a link once: in place when the reason has it, else after the reason", () => {
    expect(
      secretRequestReasonParts({ reason: "Sign in at https://a.dev/login. Then paste it." }),
    ).toEqual({
      before: "Sign in at ",
      link: { href: "https://a.dev/login", host: "a.dev" },
      after: ". Then paste it.",
    });
    expect(
      secretRequestReasonParts({ url: "https://a.dev", reason: "Open https://a.dev to sign in" }),
    ).toMatchObject({ before: "Open ", after: " to sign in" });
    expect(
      secretRequestReasonParts({ url: "https://a.dev/keys", reason: "to create checkouts " }),
    ).toMatchObject({
      before: "to create checkouts ",
      link: { href: "https://a.dev/keys" },
      after: "",
    });
    expect(
      secretRequestReasonParts({
        url: "https://a.dev",
        reason: "Not https://a.dev-old or https://a.dev.io: open https://a.dev, then paste.",
      }),
    ).toMatchObject({
      before: "Not https://a.dev-old or https://a.dev.io: open ",
      after: ", then paste.",
    });
    expect(
      secretRequestReasonParts({ reason: "Did you open https://a.dev? Paste it." }),
    ).toMatchObject({ before: "Did you open ", after: "? Paste it." });
    expect(
      secretRequestReasonParts({ reason: "Open [keys](https://a.dev/keys) and copy one." }),
    ).toMatchObject({ before: "Open keys (", after: ") and copy one." });
    expect(
      secretRequestReasonParts({
        url: "https://a.dev",
        reason: "Use https://b.dev/?next=https://a.dev",
      }),
    ).toMatchObject({ before: "Use https://b.dev/?next=https://a.dev ", after: "" });
    expect(secretRequestReasonParts({ reason: "Paste the code." })).toEqual({
      before: "Paste the code.",
      link: null,
      after: "",
    });
  });
});

describe("secretRequestFailureMessage", () => {
  it("passes through server errors but hides anything that could echo the payload", () => {
    expect(
      secretRequestFailureMessage(new SecretRequestError({ reason: "already_answered" })),
    ).toBe("This secret request was already answered.");
    expect(secretRequestFailureMessage(new Error('Expected string, got "whsec_1"'))).toBe(
      "Could not answer the request. Try again.",
    );
    expect(secretRequestFailureMessage(undefined)).toBe("Could not answer the request. Try again.");
  });
});

describe("secretRequestSources", () => {
  const onePassword = SecretProviderId.make("1password");
  const providers = {
    [onePassword]: {
      kind: SecretProviderKind.make("one_password"),
      label: "1Password",
      config: { account: "my" },
    },
    [SecretProviderId.make("later")]: {
      kind: SecretProviderKind.make("from_a_newer_build"),
      label: "Later",
      config: {},
    },
  };

  it("answers with a reference only in the provider's syntax", () => {
    const [source] = secretRequestSources({ secretRequestReferences: true }, providers);
    if (source === undefined) throw new Error("expected a source");
    const item = {
      id: TurnItemId.make("item-1"),
      threadId: ThreadId.make("thread-1"),
      label: "Deploy token",
    };
    expect(
      secretRequestAnswerInput(item, {
        type: "reference",
        source,
        reference: " op://vault/item/field ",
      })?.answer,
    ).toEqual({
      type: "reference",
      reference: { provider: onePassword, reference: "op://vault/item/field" },
    });
    expect(
      secretRequestAnswerInput(item, { type: "reference", source, reference: "vault/item" }),
    ).toBeNull();
    expect(source.interactiveRead).toBe(false);
    expect(
      secretRequestAnswerInput(item, {
        type: "reference",
        source,
        reference: "op://vault/item/field",
        allowInteraction: true,
      }),
    ).toBeNull();
    // A reference answers one value, never a card with fields.
    const fields = [{ name: "password", label: "Password" }];
    expect(
      secretRequestAnswerInput(
        { ...item, fields },
        { type: "reference", source, reference: "op://vault/item/field" },
      ),
    ).toBeNull();
  });

  it("uses each environment's authoritative catalog and retains unavailable references without enabling them", () => {
    const id = SecretProviderId.make("work");
    const kind = SecretProviderKind.make("remote_vault");
    const descriptor: SecretProviderDescriptor = {
      kind,
      label: "Remote vault",
      available: true,
      configFields: [],
      capabilities: ["interactiveRead"],
      referencePlaceholder: "vault://item",
      invalidReferenceMessage: "Choose an item.",
    };
    const configured = {
      [id]: { kind, label: "Work", config: { privateState: "not-a-client-authority" } },
    };
    const first = { secretProviderCatalog: [descriptor] };
    const second = { secretProviderCatalog: [{ ...descriptor, available: false }] };
    const [source] = configuredSecretSources(configured, undefined, first);
    expect(source).toMatchObject({
      id,
      kind,
      available: true,
      interactiveRead: true,
      referencePlaceholder: "vault://item",
    });
    if (!source) throw new Error("expected the independent vault");
    expect(secretRequestReference(source, "vault://item")).toEqual({
      provider: id,
      reference: "vault://item",
    });
    expect(secretRequestReference(source, "vault://item\nother")).toBeUndefined();
    const item = {
      id: TurnItemId.make("interactive-item"),
      threadId: ThreadId.make("interactive-thread"),
      label: "Password",
    };
    const reply = { type: "reference", source, reference: "vault://item" } as const;
    expect(secretRequestAnswerInput(item, reply)?.answer).not.toHaveProperty("allowInteraction");
    expect(secretRequestAnswerInput(item, { ...reply, allowInteraction: true })?.answer).toEqual({
      type: "reference",
      reference: { provider: id, reference: "vault://item" },
      allowInteraction: true,
    });
    expect(configuredSecretSources(configured, undefined, second)).toEqual([]);
    const [unavailable] = secretRequestSources(
      { ...second, secretRequestReferences: true },
      configured,
    );
    expect(unavailable).toMatchObject({
      id,
      label: "Work",
      available: false,
      interactiveRead: false,
    });
    if (!unavailable) throw new Error("expected the saved unavailable source");
    expect(secretRequestReference(unavailable, "vault://item")).toBeUndefined();
    expect(configuredSecretSources(providers, undefined, { secretProviderCatalog: [] })).toEqual(
      [],
    );
    expect(secretProviderCatalog({ secretProviderCatalog: [] })).toEqual([]);
    expect(secretProviderCatalog(undefined).some((entry) => entry.kind === "one_password")).toBe(
      true,
    );
    expect(configured[id]?.config).toEqual({ privateState: "not-a-client-authority" });
  });
});
