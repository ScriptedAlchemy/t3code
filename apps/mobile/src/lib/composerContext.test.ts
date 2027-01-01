import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  contextWithReceipts,
  planPluginContextSend,
  pluginContextReceipts,
  pluginContextRecordFromChoice,
} from "@t3tools/client-runtime/pluginRuntime/composerContext";
import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  ComposerContextId,
  type OrchestrationMessageContext,
  type PluginContextRecord,
} from "@t3tools/contracts/composerContext";
import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { collectComposerInlineTokens } from "@t3tools/shared/composerInlineTokens";
import { markdownMathRanges } from "@t3tools/shared/markdownMath";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  formatComposerContextReference,
  projectComposerContextForProvider,
} from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "@rstest/core";
import {
  composerContextEditorTokens,
  composerSkillLabels,
  composerContextSendBlockReason,
  composerMentionPath,
  referencedComposerContext,
  uploadedComposerContext,
  serializeComposerMessageForServer,
} from "./composerContext";
import { pullRequestComposerContext } from "@t3tools/client-runtime/pull-request-agent-tasks";

const terminal = {
  version: 1 as const,
  kind: "terminal" as const,
  contextId: ComposerContextId.make("terminal-1"),
  label: "Build output",
  terminalId: "main",
  terminalLabel: "Terminal",
  lineStart: 4,
  lineEnd: 5,
  text: "build failed\nretry",
};
const image = {
  version: 1 as const,
  kind: "image" as const,
  contextId: ComposerContextId.make("image-1"),
  label: "Screenshot",
  attachmentId: "local-image",
  name: "shot.png",
  mimeType: "image/png",
  sizeBytes: 123,
};
const annotation = {
  version: 1 as const,
  kind: "preview-annotation" as const,
  contextId: ComposerContextId.make("preview-1"),
  label: "Button",
  annotationId: "button-1",
  pageUrl: "https://example.com",
  pageTitle: null,
  comment: "Keep the cart",
  targetSummary: "Button",
  styleChanges: [],
  screenshotContextId: image.contextId,
};

describe("mobile composer context", () => {
  it("blocks required plugin drafts even with a preview and verifies optional bindings", () => {
    const record: PluginContextRecord = {
      version: 1,
      kind: "plugin",
      contextId: terminal.contextId,
      label: "Build",
      pluginId: "example/build",
      codecId: "excerpt",
      schemaVersion: 1,
      required: true,
      scope: { environmentId: EnvironmentId.make("local"), projectId: null, threadId: null },
      scopePolicy: "retain",
      sources: [{ sourceId: "build", sourceRevision: "r1" }],
      payload: { text: "opaque input" },
    };
    const text = formatComposerContextReference(record);
    const preview = { releaseId: "v1", text: "Previous send", sources: [] };
    for (const value of [record, { ...record, prepared: preview }]) {
      expect(composerContextSendBlockReason({ version: 1, records: [value] })).not.toBeNull();
    }
    const optional = { version: 1 as const, records: [{ ...record, required: false }] };
    expect(composerContextSendBlockReason(optional, text, undefined, record.scope)).toBeNull();
    expect(
      composerContextSendBlockReason(optional, text, undefined, {
        ...record.scope,
        environmentId: EnvironmentId.make("other"),
      }),
    ).not.toBeNull();
    expect(composerContextSendBlockReason(undefined, text)).toEqual({
      title: "Some context is unavailable",
      detail: "Remove some context from the draft and try again.",
    });
    const collision = { version: 1 as const, records: [terminal] };
    expect(composerContextSendBlockReason(collision, text)).not.toBeNull();
    expect(composerContextSendBlockReason(undefined, "ordinary text")).toBeNull();
    const receipt = {
      version: 1 as const,
      kind: "plugin" as const,
      contextId: record.contextId,
      label: record.label,
      payload: { prepared: preview },
    };
    const quoted = `\`${text}\``;
    expect(
      composerContextSendBlockReason({ version: 1, records: [receipt] }, quoted),
    ).not.toBeNull();
    expect(composerContextSendBlockReason(undefined, quoted)).toBeNull();
    const projected = projectComposerContextForProvider({
      text,
      records: [{ ...record, required: false, prepared: preview }],
    });
    expect(projected).toContain('unavailable="true"');
    expect(projected).not.toContain("opaque input");
    expect(projected).not.toContain("Previous send");
  });

  it("admits a prepared plugin send by its draft records, never by its receipts", () => {
    const scope = {
      environmentId: EnvironmentId.make("local"),
      projectId: ProjectId.make("project-1"),
      threadId: ThreadId.make("thread-1"),
    };
    const pin = {
      codecId: "example/build/excerpt",
      pluginId: "example/build",
      releaseId: "v1",
      schemaVersion: 1,
      generation: "g1",
    };
    const sources = [{ sourceId: "build", sourceRevision: "r1" }];
    // As a pick adds it: required, blocked outside its thread.
    const record = pluginContextRecordFromChoice({
      scope,
      pin,
      choice: { label: "Build", reference: "build:1" },
      prepared: { releaseId: "v1", text: "Picked", sources },
      contextId: "plugin-1",
    })!;
    expect(record.required).toBe(true);
    const text = `Check ${formatComposerContextReference(record)}`;
    const draft: OrchestrationMessageContext = { version: 1, records: [terminal, record] };
    const plan = planPluginContextSend(scope, text, [record], [pin])!;
    const receipts = pluginContextReceipts(scope, plan, [
      { releaseId: "v1", text: "Build passed", sources },
    ])!;
    const sent = contextWithReceipts(draft, plan, receipts);
    // The send path's old check: the receipt alone refused every prepared plugin send.
    expect(composerContextSendBlockReason(sent, text, undefined, scope)).not.toBeNull();
    expect(composerContextSendBlockReason(sent, text, undefined, scope, draft)).toBeNull();
    // A draft record that was not read again for this send still needs its codec.
    expect(composerContextSendBlockReason(draft, text, undefined, scope, draft)).not.toBeNull();
    // The draft record's scope still applies to what was read again.
    expect(
      composerContextSendBlockReason(
        sent,
        text,
        undefined,
        { ...scope, threadId: ThreadId.make("thread-2") },
        draft,
      ),
    ).not.toBeNull();
    // A receipt with no draft record behind it, as a restored send holds, still blocks.
    expect(
      composerContextSendBlockReason(sent, text, undefined, scope, { version: 1, records: [] }),
    ).not.toBeNull();
    // The receipts are what leave, so their budget is checked.
    const extra = Array.from({ length: COMPOSER_CONTEXT_MAX_RECORDS }, (_, index) => ({
      ...terminal,
      contextId: ComposerContextId.make(`terminal-${index + 2}`),
    }));
    const crowded = { version: 1 as const, records: [...sent.records, ...extra] };
    expect(composerContextSendBlockReason(crowded, text, undefined, scope, draft)?.title).toBe(
      "Too much context",
    );
  });

  it("blocks context over the count or aggregate wire budget as too much context", () => {
    const record = {
      ...annotation,
      styleChangeDetails: Array.from({ length: 200 }, () => ({
        targetId: "element",
        selector: null,
        property: "content",
        previousValue: "x".repeat(8_000),
        value: "y".repeat(8_000),
      })),
    };
    expect(composerContextSendBlockReason({ version: 1, records: [record] })).toBeNull();
    expect(
      composerContextSendBlockReason({
        version: 1,
        records: Array.from({ length: 6 }, (_, index) => ({
          ...record,
          contextId: ComposerContextId.make(`preview-${index}`),
        })),
      }),
    ).toEqual({
      title: "Too much context",
      detail: "This draft has too much context to send. Remove some context items and try again.",
    });
    expect(
      composerContextSendBlockReason({
        version: 1,
        records: Array.from({ length: COMPOSER_CONTEXT_MAX_RECORDS + 1 }, () => terminal),
      }),
    ).toEqual({
      title: "Too much context",
      detail: `Remove context items until there are at most ${COMPOSER_CONTEXT_MAX_RECORDS}.`,
    });
  });

  it("opens the full file path from bare, quoted, and canonical mentions", () => {
    expect(composerMentionPath("@src/Checkout.tsx")).toBe("src/Checkout.tsx");
    expect(composerMentionPath('@"src/My Checkout.tsx"')).toBe("src/My Checkout.tsx");
    expect(composerMentionPath("[Checkout.tsx](src/Checkout.tsx)")).toBe("src/Checkout.tsx");
    const mention = {
      version: 1 as const,
      kind: "mention" as const,
      contextId: ComposerContextId.make("mention-1"),
      label: "Checkout.tsx",
      path: "src/Checkout.tsx",
    };
    expect(
      composerMentionPath(formatComposerContextReference(mention), {
        version: 1,
        records: [mention],
      }),
    ).toBe("src/Checkout.tsx");
    expect(composerMentionPath(formatComposerContextReference(mention))).toBeNull();
    expect(composerMentionPath("$playwright")).toBeNull();
    expect(
      composerMentionPath(formatComposerContextReference(terminal), {
        version: 1,
        records: [terminal],
      }),
    ).toBeNull();
  });

  it("keeps exact source positions and repeated references alongside existing native tokens", () => {
    const reference = formatComposerContextReference(terminal);
    const citation = serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("remote"),
      threadId: ThreadId.make("thread"),
      messageId: MessageId.make("message"),
      text: "日本語 🚀 with @file.ts and $HOME",
      start: 0,
      end: 33,
      prefix: "",
      suffix: "",
    });
    const text = `Use $babysit with $disabled $agentOnly $HOME $PATH $anything $notaskill $20 $20k and [app.ts](src/app.ts) with ${reference} then ${reference} (${citation}),${citation}!`;
    const babysit: ServerProviderSkill = {
      name: "babysit",
      path: "/skills/babysit",
      enabled: true,
    };
    const disabled = { ...babysit, name: "disabled", enabled: false };
    const agentOnly = { ...babysit, name: "agentOnly", userInvocable: false };
    const skills = [babysit, disabled, agentOnly];
    const tokens = composerContextEditorTokens(
      text,
      collectComposerInlineTokens(text, { findMath: markdownMathRanges }),
      composerSkillLabels(skills),
    );
    expect(tokens.map((token) => token.source)).toEqual([
      "$babysit",
      "[app.ts](src/app.ts)",
      reference,
      reference,
      citation,
      citation,
    ]);
    for (const token of tokens) expect(text.slice(token.start, token.end)).toBe(token.source);
    expect(
      composerContextEditorTokens(
        text,
        collectComposerInlineTokens(text, { findMath: markdownMathRanges }),
        composerSkillLabels([]),
      ).map((token) => token.type),
    ).toEqual(["mention", "context", "context", "citation", "citation"]);
    expect(
      composerContextEditorTokens(
        text,
        collectComposerInlineTokens(text, { findMath: markdownMathRanges }),
        composerSkillLabels([{ ...babysit, name: "HOME" }]),
      )
        .filter((token) => token.type === "skill")
        .map((token) => token.source),
    ).toEqual(["$HOME"]);
    const promoted = [
      babysit,
      { ...disabled, enabled: true },
      { ...agentOnly, userInvocable: true },
    ];
    expect(
      composerContextEditorTokens(
        text,
        collectComposerInlineTokens(text, { findMath: markdownMathRanges }),
        composerSkillLabels(promoted),
      )
        .filter((token) => token.type === "skill")
        .map((token) => token.source),
    ).toEqual(["$babysit", "$disabled", "$agentOnly"]);
    expect(
      composerContextEditorTokens(
        text,
        collectComposerInlineTokens(text, { findMath: markdownMathRanges }),
        composerSkillLabels(skills),
      )
        .filter((token) => token.type === "skill")
        .map((token) => token.source),
    ).toEqual(["$babysit"]);
  });

  it("removes deleted payloads but keeps the screenshot linked to a remaining annotation", () => {
    const context: OrchestrationMessageContext = {
      version: 1,
      records: [terminal, annotation, image],
    };
    expect(
      referencedComposerContext(formatComposerContextReference(annotation), context)?.records,
    ).toEqual([annotation, image]);
    expect(referencedComposerContext("plain text", context)).toBeUndefined();
  });

  it("binds uploaded files to their wire ids and preserves terminal payloads for every provider", () => {
    const context = uploadedComposerContext(
      { version: 1, records: [terminal, image] },
      [{ id: "local-image" }],
      [{ id: "uploaded-image" }],
    );
    expect(context?.records).toEqual([terminal, { ...image, attachmentId: "uploaded-image" }]);
    const prompt = projectComposerContextForProvider({
      text: formatComposerContextReference(terminal),
      records: context!.records,
    });
    expect(prompt).toContain("4 | build failed\n5 | retry");
    expect(prompt).not.toContain('unavailable="true"');
  });
});

describe("host context compatibility", () => {
  it("sends an image-only prompt as the attachment-only prompt and keeps the image", () => {
    const context: OrchestrationMessageContext = { version: 1, records: [image] };
    const reference = formatComposerContextReference(image);
    expect(serializeComposerMessageForServer(reference, context)).toEqual({
      text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
      context,
    });
    const withProse = `${reference} what is this?`;
    expect(serializeComposerMessageForServer(withProse, context)).toEqual({
      text: withProse,
      context,
    });
  });

  it("carries the current PR diff file within the composer wire limits", () => {
    const metadata = {
      number: 42,
      title: "Fix checkout",
      url: "https://github.com/example/repo/pull/42",
      headBranch: "fix-checkout",
      baseBranch: "main",
      state: "open" as const,
      isDraft: false,
    };
    const filePath = " src/checkout.ts ";
    const record = pullRequestComposerContext(metadata, "pr-42", filePath);
    expect(record.filePath).toBe(filePath);
    const prompt = projectComposerContextForProvider({
      text: formatComposerContextReference(record),
      records: [record],
    });
    expect(prompt).toContain(metadata.url);
    expect(prompt).toContain(JSON.stringify(filePath));
    expect(composerContextSendBlockReason({ version: 1, records: [record] })).toBeNull();
    const large = pullRequestComposerContext(
      {
        ...metadata,
        title: "x".repeat(3000),
        headBranch: "y".repeat(3000),
        baseBranch: "z".repeat(3000),
      },
      "pr-42",
      `src/${"[long file]".repeat(500)}.ts`,
    );
    expect(composerContextSendBlockReason({ version: 1, records: [large] })).toBeNull();
  });
});
