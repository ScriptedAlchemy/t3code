// oxlint-disable t3code/no-mock-soup-in-tests -- Exercises the real composer store and send path with native storage, React and React Native mocked.
// Real composer store + real send code; only I/O is mocked.
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import { beforeEach, describe, expect, it, rs } from "@rstest/core";

import { sourceGT } from "../i18n/testing.ts";

const fileMocks = rs.hoisted(() => {
  let document = JSON.stringify({ schemaVersion: 1, drafts: {} });
  return {
    getDocument: () => document,
    setDocument: (value: unknown) => {
      document = typeof value === "string" ? value : JSON.stringify(value);
    },
    Directory: class {
      create() {}
      list() {
        return [];
      }
    },
    File: class {
      exists = true;
      size = 3;
      parentDirectory = null;
      uri = "file:///documents/attachment.png";
      create() {}
      async copy() {}
      moveSync() {}
      async text() {
        return document;
      }
      async base64() {
        return "YWJj";
      }
      write(value: string) {
        document = value;
      }
    },
  };
});
rs.mock("expo-file-system", () => ({
  Directory: fileMocks.Directory,
  File: fileMocks.File,
  FileMode: {},
  Paths: { document: { uri: "file:///documents" } },
}));

const state = rs.hoisted(() => ({
  serverConfig: null as unknown,
  pendingRequests: { approvals: [], userInputs: [] } as unknown,
  enqueue: rs.fn(async (_input: unknown) => undefined),
  approve: rs.fn(),
  thread: {
    id: "thread",
    environmentId: "secondary",
    lineage: { rootThreadId: "thread", parentThreadId: null, relationshipToParent: null },
    projectId: "project",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    runtime: null,
    latestRun: null as unknown,
  },
  uuid: 0,
}));

rs.mock("react", () => ({
  useCallback: <A>(callback: A) => callback,
  useEffect: () => {},
  useLayoutEffect: () => {},
  useRef: <A>(current: A) => ({ current }),
  useMemo: <A>(factory: () => A) => factory(),
  useState: <A>(initial: A | (() => A)) => [
    typeof initial === "function" ? (initial as () => A)() : initial,
    rs.fn(),
  ],
}));
rs.mock("expo-crypto", () => ({ randomUUID: () => `crypto-${state.uuid++}` }));
rs.mock("gt-react-native", () => {
  const gt = actualGtReactNative;
  return { ...gt, useGT: () => sourceGT, useLocale: () => "en", useMessages: () => gt.mSource };
});
rs.mock("../lib/clock", () => ({ useNowMinuteMs: () => 0 }));
rs.mock("../lib/attachmentUpload", () => {
  const { Effect } = effect2;
  return {
    releasePendingAttachmentUploads: rs.fn(async () => undefined),
    prepareTurnAttachments: rs.fn(
      (input: { readonly attachments: ReadonlyArray<{ readonly id: string }> }) =>
        Effect.succeed({
          status: "ready",
          attachments: input.attachments.map((attachment) => ({
            type: "image",
            id: `uploaded-${attachment.id}`,
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 1,
          })),
        }),
    ),
  };
});
rs.mock("../lib/uuid", () => ({ uuidv4: () => `u${state.uuid++}` }));
rs.mock("../lib/composerAttachmentPreviewRetention", () => ({
  registerComposerAttachmentUnusedHandler: () => {},
  retainComposerAttachmentFileForPreview: () => () => {},
}));
rs.mock("../lib/composerImages", () => ({
  ...rs.requireActual<typeof import("../lib/composerImages")>("../lib/composerImages"),
  removePersistedComposerAttachmentFile: rs.fn(async () => undefined),
}));
rs.mock("./assets", () => ({ assetEnvironment: {} }));
rs.mock("./attachments", () => ({ attachmentEnvironment: {} }));
rs.mock("./queued-run-edit", () => ({
  ...queuedEditDraftKey,
  useQueuedRunEdit: () => null,
  getQueuedRunEdit: () => null,
  keptQueuedEditAttachments: () => [],
  startQueuedRunEditSave: () => () => true,
  resolveQueuedEditPayload: () => ({ attachments: [] }),
}));
rs.mock("./preferences", () => {
  const { Atom, AsyncResult } = effectReactivity;
  return { mobilePreferencesAtom: Atom.make(AsyncResult.success({})) };
});
rs.mock("react-native", () => ({ Alert: { alert: rs.fn() } }));
rs.mock("@effect/atom-react", () => ({
  useAtomValue: <A>(atom: Atom.Atom<A>) => appAtomRegistry.get(atom),
}));
rs.mock("./entities", () => ({ useEnvironmentServerConfig: () => null }));
rs.mock("./orchestration", () => ({ orchestrationEnvironment: {} }));
rs.mock("./query", () => ({ useEnvironmentQuery: () => ({ data: undefined }) }));
rs.mock("./session", () => ({
  environmentSession: {},
  readEnvironmentScope: (_environmentId: string, scope: string) =>
    scope === AuthOrchestrationOperateScope,
}));
rs.mock("./use-thread-selection", () => ({
  useThreadSelection: () => ({
    selectedThread: state.thread,
    selectedThreadCreation: null,
    selectedEnvironmentRuntime: { connectionState: "connected", serverConfig: state.serverConfig },
  }),
}));
rs.mock("./use-thread-detail", () => ({
  useSelectedThreadProjection: () => null,
  useSelectedThreadOutline: () => null,
  useQuietThreadStructure: () => null,
  useThreadStructureValue: (_ref: unknown, select: (structure: null) => unknown) => select(null),
  useSelectedThreadVisibleTurnItems: () => [],
  useQuietVisibleTurnItems: () => [],
  useQuietVisibleTurnItemsValue: (_ref: unknown, select: (rows: never[]) => unknown) => select([]),
  useSelectedThreadPendingRequests: () => state.pendingRequests,
}));
rs.mock("./use-atom-command", () => ({ useAtomCommand: <A>(command: A) => command }));
rs.mock("./threads", () => {
  const { Atom } = effectReactivity;
  return {
    environmentThreadDetails: {
      queueWorkflowAtom: () => Atom.make(null),
      checkpointSummariesAtom: () => Atom.make([]),
      sequenceAtom: () => Atom.make(0),
      pendingRequestsAtom: () => Atom.make(state.pendingRequests),
    },
    threadEnvironment: {
      respondToApproval: state.approve,
      respondToUserInput: rs.fn(),
      uploadFeedback: rs.fn(),
      editQueuedRun: rs.fn(),
    },
  };
});
rs.mock("./use-thread-outbox", () => {
  const { Atom } = effectReactivity;
  return { dispatchingQueuedMessageIdsAtom: Atom.make({}), useThreadOutboxMessages: () => ({}) };
});
rs.mock("./thread-outbox", () => {
  const { Atom } = effectReactivity;
  return {
    enqueueThreadOutboxMessage: state.enqueue,
    flushThreadOutbox: async () => undefined,
    threadOutboxManager: { load: async () => true, queuedMessagesByThreadKeyAtom: Atom.make({}) },
  };
});
rs.mock("./composer-attachment-uploads", () => {
  const { Atom } = effectReactivity;
  return {
    composerAttachmentUploadsAtom: Atom.make({}),
    composerAttachmentUploadBlockReason: () => null,
    composerAttachmentsStillUploading: () => false,
    uploadComposerAttachmentShared: rs.fn(),
  };
});
rs.mock("../lib/commandMetadata", () => ({
  makeQueuedMessageMetadata: () => ({
    messageId: `main-${state.uuid++}`,
    commandId: `maincmd-${state.uuid++}`,
    createdAt: "2026-09-05T00:00:00.000Z",
  }),
}));
rs.mock("../lib/copyTextWithHaptic", () => ({ copyTextWithHaptic: rs.fn() }));
rs.mock("./use-remote-environment-registry", () => ({ setPendingConnectionError: rs.fn() }));

import { Alert } from "react-native";
import { parseSideChatCommand, splitSideQuestion } from "@t3tools/shared/composerTrigger";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { trimMessageText } from "@t3tools/shared/model";
import type { DraftComposerAttachment } from "../lib/composerImages";
import { appAtomRegistry } from "./atom-registry";
import { hasInlineSideMarker, savedQuestionStillInText } from "./side-question";
import { useThreadComposerState } from "./use-thread-composer-state";
import * as Drafts from "./use-composer-drafts";
import * as actualGtReactNative from "gt-react-native" with { rstest: "importActual" };
import * as effect2 from "effect" with { rstest: "importActual" };
import * as queuedEditDraftKey from "./queued-edit-draft-key" with { rstest: "importActual" };
import * as effectReactivity from "effect/reactivity" with { rstest: "importActual" };

const KEY = "secondary:thread";

const persistedAt3e89ed = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  drafts: Schema.Record(
    Schema.String,
    Schema.Struct({
      text: Schema.String,
      attachments: Schema.Array(Schema.Unknown),
      sentSideMessages: Schema.optional(
        Schema.Array(
          Schema.Struct({
            targetThreadId: Schema.String,
            forkCommandId: Schema.String,
            commandId: Schema.String,
            messageId: Schema.String,
            draft: Schema.Struct({
              text: Schema.String,
              attachments: Schema.Array(Schema.Unknown),
              modelSelection: Schema.Struct({ instanceId: Schema.String, model: Schema.String }),
              runtimeMode: Schema.Literals([
                "approval-required",
                "auto-accept-edits",
                "full-access",
              ]),
              interactionMode: Schema.Literals(["default", "plan"]),
            }),
          }),
        ),
      ),
    }),
  ),
});

function resetWorld() {
  Drafts.resetComposerDraftsLoadState();
  fileMocks.setDocument({ schemaVersion: 1, drafts: {} });
  appAtomRegistry.set(Drafts.composerDraftsAtom, {});
  appAtomRegistry.set(Drafts.stickyComposerModelSelectionAtom, null);
  state.thread.runtimeMode = "full-access";
  state.thread.interactionMode = "default";
  state.thread.modelSelection = { instanceId: "codex", model: "gpt-5.4" };
  state.thread.lineage = {
    rootThreadId: "thread",
    parentThreadId: null,
    relationshipToParent: null,
  };
  state.serverConfig = {
    providers: [{ instanceId: "codex", driver: "codex", enabled: true, models: [] }],
    environment: { capabilities: { sideChats: true } },
  } as unknown as ServerConfig;
  state.pendingRequests = { approvals: [], userInputs: [] } as PendingThreadRequests;
  state.enqueue.mockClear();
  state.approve.mockReset();
  state.approve.mockResolvedValue(AsyncResult.success(undefined));
  rs.mocked(Alert.alert).mockClear();
}

const live = () => Drafts.getComposerDraftSnapshot(KEY);
const messages = () => live().sentSideMessages ?? [];

function file(id: string): DraftComposerAttachment {
  return {
    type: "file",
    id,
    name: `${id}.log`,
    mimeType: "text/plain",
    sizeBytes: 3,
    fileUri: `file:///documents/${id}`,
  } as DraftComposerAttachment;
}

function image(id: string): DraftComposerAttachment {
  return {
    ...file(id),
    type: "image",
    mimeType: "image/png",
    previewUri: `file:///documents/${id}`,
  } as DraftComposerAttachment;
}

/** Server model: dedupes by messageId; records every run. */
type Outcome = "ok" | "fail" | "lostAck" | "hold";
interface SideCall {
  ids: { messageId: string; commandId: string; targetThreadId: string; forkCommandId: string };
  sentBefore: boolean;
  text: string;
  attachments: string[];
  context: string[];
  settings: unknown;
}
function makeServer() {
  const ran = new Map<string, string>();
  const ignored: SideCall[] = [];
  const calls: SideCall[] = [];
  const callWaiters: Array<{ count: number; resolve: () => void }> = [];
  let next: Outcome = "ok";
  const holds: Array<(o: Outcome) => void> = [];
  const startSideChat = rs.fn(
    async (
      _ref: unknown,
      message: {
        text: string;
        attachments: ReadonlyArray<{ id: string }>;
        context?: { records: ReadonlyArray<{ contextId: string }> };
      },
      settings: unknown,
      attempt: { ids: SideCall["ids"]; sentBefore: boolean },
    ) => {
      const call: SideCall = {
        ids: { ...attempt.ids },
        sentBefore: attempt.sentBefore,
        text: message.text,
        attachments: message.attachments.map((a) => a.id),
        context: message.context?.records.map((a) => a.contextId) ?? [],
        settings,
      };
      calls.push(call);
      for (let index = callWaiters.length - 1; index >= 0; index -= 1) {
        const waiter = callWaiters[index]!;
        if (calls.length >= waiter.count) {
          callWaiters.splice(index, 1);
          waiter.resolve();
        }
      }
      const outcome = next;
      next = "ok";
      if (outcome === "hold") {
        const held = Promise.withResolvers<Outcome>();
        holds.push(held.resolve);
        const finalOutcome = await held.promise;
        if (finalOutcome === "fail") return false;
        const prior = ran.get(attempt.ids.messageId);
        if (prior !== undefined && prior !== message.text) ignored.push(call);
        if (prior === undefined) ran.set(attempt.ids.messageId, message.text);
        return finalOutcome === "ok";
      }
      if (outcome === "fail") return false;
      const prior = ran.get(attempt.ids.messageId);
      if (prior !== undefined && prior !== message.text) ignored.push(call);
      if (prior === undefined) ran.set(attempt.ids.messageId, message.text);
      return outcome === "ok";
    },
  );
  return {
    ran,
    ignored,
    calls,
    startSideChat,
    setNext(o: Outcome) {
      next = o;
    },
    waitForCall(count: number) {
      if (calls.length >= count) return Promise.resolve();
      return new Promise<void>((resolve) => callWaiters.push({ count, resolve }));
    },
    release(o: Outcome) {
      holds.shift()?.(o);
    },
  };
}

async function realSend(
  server: ReturnType<typeof makeServer>,
  beforeDispatch?: (text: string, hasAttachmentsOrContext: boolean) => Promise<boolean>,
) {
  const composer = useThreadComposerState({ startSideChat: server.startSideChat } as never);
  const sideBefore = server.calls.length;
  const mainBefore = state.enqueue.mock.calls.length;
  const result = await composer.onSendMessage(undefined, beforeDispatch);
  const side = server.calls.slice(sideBefore);
  const main = state.enqueue.mock.calls.slice(mainBefore).map(
    (c) =>
      c[0] as {
        text: string;
        attachments: ReadonlyArray<{ id: string }>;
        runtimeMode: string;
        modelSelection: unknown;
        interactionMode: string;
      },
  );
  return { result, side, main };
}

function displayed(server: ReturnType<typeof makeServer>) {
  const composer = useThreadComposerState({ startSideChat: server.startSideChat } as never);
  return {
    modelSelection: composer.modelSelection,
    runtimeMode: composer.runtimeMode,
    interactionMode: composer.interactionMode,
  };
}

const Q = "/side secret question";
const NOTE = "note for later";
async function returned(
  server: ReturnType<typeof makeServer>,
  note: string,
  outcome: Outcome,
  qFile?: DraftComposerAttachment,
  q = Q,
) {
  Drafts.setComposerDraftText(KEY, q);
  if (qFile) attachAtCaret([qFile], live().text.length);
  server.setNext("hold");
  const n = server.calls.length;
  const pending = realSend(server);
  await server.waitForCall(n + 1);
  if (note) Drafts.setComposerDraftText(KEY, note);
  server.release(outcome);
  await pending;
  return server.calls[n]!;
}
/** What the attach button does: the chip goes in at the caret. */
function attachAtCaret(files: DraftComposerAttachment[], at: number) {
  const text = live().text;
  Drafts.appendComposerDraftAttachments(KEY, files, {
    appendReference: true,
    skipImageReferencesWithoutText: true,
    insertion: { text, start: at, end: at },
  });
}

beforeEach(async () => {
  await Drafts.flushComposerDrafts().catch(() => undefined);
  resetWorld();
  await Drafts.waitForComposerDraftsLoaded();
});

describe("a side question line in the phone composer", () => {
  it("F1 a file attached inside the returned question goes to the side chat, not the main draft", async () => {
    const s = makeServer();
    await returned(s, NOTE, "fail");
    attachAtCaret([file("added")], live().text.length);
    const r = await realSend(s);
    expect(r.side[0]!.attachments).toEqual(["uploaded-added"]);
    expect(r.main).toEqual([]);
    expect(live().attachments.map((a) => a.id)).toEqual([]);
    expect(live().text).toBe(NOTE);
  });

  it("F2 attaching a file to the note leaves an unchanged question on its IDs (no second run)", async () => {
    const s = makeServer();
    const original = await returned(s, NOTE, "lostAck", file("qf"));
    attachAtCaret([file("nf")], NOTE.length);
    const r = await realSend(s);
    expect(r.side[0]!.ids.messageId).toBe(original.ids.messageId);
    expect([...s.ran.values()]).toHaveLength(1);
    expect(live().attachments.map((a) => a.id)).toEqual(["nf"]);
  });

  it("F3 a note that mentions /side is the safety stop while the saved question is still there", async () => {
    const s = makeServer();
    await returned(s, "see /side secret question", "fail");
    Drafts.setComposerDraftText(KEY, "see /side secret question");
    const r = await realSend(s);
    expect(r.side).toEqual([]);
    expect(r.main).toEqual([]);
    expect(live().text).toBe("see /side secret question");
    expect(Alert.alert).toHaveBeenCalledWith(
      "Side chat not started",
      "Put /side at the start of a line to ask privately, or remove it to send this to the main thread.",
    );
  });

  it("F4 select-all paste with a mid-line /side is ordinary text for the main thread", async () => {
    const s = makeServer();
    await returned(s, NOTE, "fail");
    Drafts.setComposerDraftText(KEY, "please review the /side command docs");
    const r = await realSend(s);
    expect(r.side).toEqual([]);
    expect(r.main.map((m) => m.text)).toEqual(["please review the /side command docs"]);
    expect(messages()).toEqual([]);
  });

  it("F5 note text never goes to the side chat when a rewrite changes note and question", async () => {
    const s = makeServer();
    const original = await returned(s, "use /side for that", "fail");
    Drafts.setComposerDraftText(KEY, "use /side for this\n\n/side secret question?");
    const r = await realSend(s);
    expect(r.side.map((c) => c.text)).toEqual(["secret question?"]);
    expect(r.main).toEqual([]);
    expect(live().text).toBe("use /side for this");
    expect(r.side[0]!.ids.messageId).not.toBe(original.ids.messageId);
  });

  it("F6 the returned question never reaches main after its marker is broken and restored", async () => {
    const s = makeServer();
    const original = await returned(s, NOTE, "fail");
    Drafts.setComposerDraftText(KEY, `${NOTE}\n\n/sid secret question`);
    Drafts.setComposerDraftText(KEY, `${NOTE}\n\n/side secret question`);
    const r = await realSend(s);
    expect(r.main).toEqual([]);
    expect(r.side.map((c) => c.text)).toEqual(["secret question"]);
    expect(r.side[0]!.ids.messageId).toBe(original.ids.messageId);
  });

  it("F7 an edited, ambiguous question survives a reload and an older app reading the drafts", async () => {
    const s = makeServer();
    await returned(s, NOTE, "fail");
    Drafts.setComposerDraftText(KEY, `${NOTE}\n\n/sidesecret question`);
    await Drafts.flushComposerDrafts();
    const saved = JSON.parse(fileMocks.getDocument()).drafts[KEY];
    const recoverableByOlderApp =
      saved.text.includes("secret question") ||
      saved.sentSideMessages.some(
        (m: { draft: { text: string } }) => parseSideChatCommand(m.draft.text) !== null,
      );
    expect(recoverableByOlderApp).toBe(true);
    Drafts.resetComposerDraftsLoadState();
    appAtomRegistry.set(Drafts.composerDraftsAtom, {});
    Drafts.ensureComposerDraftsLoaded();
    await Drafts.waitForComposerDraftsLoaded();
    expect(live().text).toBe(`${NOTE}\n\n/sidesecret question`);
  });

  it("F8 glued marker edits are refused, not retried (spec: glue is ambiguous)", async () => {
    const s = makeServer();
    await returned(s, NOTE, "fail");
    Drafts.setComposerDraftText(KEY, `${NOTE}\n\napps/side secret question`);
    const r = await realSend(s);
    expect(r.side).toEqual([]);
    expect(r.main).toEqual([]);
    expect(live().text).toBe(`${NOTE}\n\napps/side secret question`);
    expect(Alert.alert).toHaveBeenCalledWith(
      "Side chat not started",
      "Put /side at the start of a line to ask privately, or remove it to send this to the main thread.",
    );
  });

  it("sends a freshly typed question privately and leaves its note in the composer", async () => {
    const s = makeServer();
    Drafts.setComposerDraftText(KEY, `${NOTE}\n\n/side fresh question`);
    const r = await realSend(s);
    expect(r.main).toEqual([]);
    expect(r.side.map((c) => c.text)).toEqual(["fresh question"]);
    expect(live().text).toBe(NOTE);
    expect(messages()).toEqual([]);
  });

  it("uses saved IDs for a note-only edit, a retry, and an edit that is undone", async () => {
    const s = makeServer();
    const original = await returned(s, NOTE, "fail");
    Drafts.setComposerDraftText(KEY, `${NOTE} edited\n\n${Q}`);
    s.setNext("fail");
    let r = await realSend(s);
    expect(r.side[0]!.ids).toEqual(original.ids);
    expect(live().text).toBe(`${NOTE} edited\n\n${Q}`);
    await Drafts.flushComposerDrafts();
    Drafts.resetComposerDraftsLoadState();
    appAtomRegistry.set(Drafts.composerDraftsAtom, {});
    Drafts.ensureComposerDraftsLoaded();
    await Drafts.waitForComposerDraftsLoaded();
    expect(live().text).toBe(`${NOTE} edited\n\n${Q}`);
    Drafts.setComposerDraftText(KEY, `${NOTE} edited\n\n${Q}!`);
    Drafts.setComposerDraftText(KEY, `${NOTE} edited\n\n${Q}`);
    r = await realSend(s);
    expect(r.side[0]!.ids.messageId).toBe(original.ids.messageId);
    expect(r.side[0]!.sentBefore).toBe(true);
  });

  it("gives an edited question new IDs and never puts its note on the side chat", async () => {
    const s = makeServer();
    const original = await returned(s, NOTE, "fail");
    Drafts.setComposerDraftText(KEY, `${NOTE}\n\n${Q} edited`);
    const r = await realSend(s);
    expect(r.side[0]!.text).toBe("secret question edited");
    expect(r.side[0]!.sentBefore).toBe(false);
    for (const key of ["messageId", "commandId", "targetThreadId", "forkCommandId"] as const)
      expect(r.side[0]!.ids[key]).not.toBe(original.ids[key]);
    expect(live().text).toBe(NOTE);
  });

  it("removes an unchanged question on a late arrival but keeps an edited one", async () => {
    const s = makeServer();
    const original = await returned(s, NOTE, "lostAck");
    Drafts.settleSentSideMessage(KEY, original.ids.messageId as never, true);
    expect(live().text).toBe(NOTE);
    expect(messages()).toEqual([]);

    const second = makeServer();
    const again = await returned(second, NOTE, "lostAck");
    Drafts.setComposerDraftText(KEY, `${NOTE}\n\n${Q} edited`);
    Drafts.settleSentSideMessage(KEY, again.ids.messageId as never, true);
    expect(live().text).toBe(`${NOTE}\n\n${Q} edited`);
    expect(messages()).toEqual([]);
    const r = await realSend(second);
    expect(r.side[0]!.text).toBe("secret question edited");
    expect(r.side[0]!.ids.messageId).not.toBe(again.ids.messageId);
  });

  it("never answers or declines a pending approval when sending a question", async () => {
    const s = makeServer();
    const beforeDispatch = rs.fn(async () => true);
    Drafts.setComposerDraftText(KEY, `${NOTE}\n\n/side secret question`);
    const r = await realSend(s, beforeDispatch);
    expect(beforeDispatch).not.toHaveBeenCalled();
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(r.side.map((c) => c.text)).toEqual(["secret question"]);
    expect(live().text).toBe(NOTE);
  });

  it("classifies context chips by the part whose text contains them", async () => {
    const s = makeServer();
    const record = {
      version: 1 as const,
      kind: "thread" as const,
      contextId: ComposerContextId.make("thread-ctx"),
      label: "Other thread",
      environmentId: EnvironmentId.make("e"),
      threadId: ThreadId.make("t"),
      title: "Other thread",
    };
    const chip = formatComposerContextReference(record);
    Drafts.setComposerDraftText(KEY, `${NOTE} ${chip}\n\n/side secret question`);
    Drafts.setComposerDraftContext(KEY, { version: 1, records: [record] });
    let r = await realSend(s);
    expect(r.side[0]!.context).toEqual([]);
    expect(r.side[0]!.text).toBe("secret question");
    expect(live().context?.records.map((entry) => entry.contextId)).toEqual(["thread-ctx"]);

    Drafts.setComposerDraftText(KEY, `${NOTE}\n\n/side secret question ${chip}`);
    Drafts.setComposerDraftContext(KEY, { version: 1, records: [record] });
    r = await realSend(s);
    expect(r.side[0]!.context).toEqual(["thread-ctx"]);
    expect(live().context).toBeUndefined();
    expect(live().text).toBe(NOTE);
  });

  it("assigns an unreferenced attachment to the note when there is one", async () => {
    const s = makeServer();
    Drafts.setComposerDraftText(KEY, `${NOTE}\n\n/side secret question`);
    Drafts.appendComposerDraftAttachments(KEY, [file("note-file")]);
    const r = await realSend(s);
    expect(r.side[0]!.attachments).toEqual([]);
    expect(live().attachments.map((a) => a.id)).toEqual(["note-file"]);
  });

  it("assigns an unreferenced attachment to the question when there is no note", async () => {
    const s = makeServer();
    Drafts.setComposerDraftText(KEY, "/side secret question");
    Drafts.appendComposerDraftAttachments(KEY, [file("question-file")]);
    const r = await realSend(s);
    expect(r.side[0]!.attachments).toEqual(["uploaded-question-file"]);
    expect(live().attachments).toEqual([]);
  });

  it("stops a glued marker when the saved prompt is only a context chip", async () => {
    const s = makeServer();
    Drafts.setComposerDraftText(KEY, "/side");
    attachAtCaret([file("q")], live().text.length);
    s.setNext("fail");
    const first = await realSend(s);
    expect(first.side).toHaveLength(1);
    attachAtCaret([file("n")], 0);
    const text = live().text;
    expect(splitSideQuestion(text)).toBeNull();
    const r = await realSend(s);
    expect(r.side).toEqual([]);
    expect(r.main).toEqual([]);
    expect(live().text).toBe(text);
    expect(Alert.alert).toHaveBeenCalledWith(
      "Side chat not started",
      "Put /side at the start of a line to ask privately, or remove it to send this to the main thread.",
    );
  });

  it("keeps a file chip with an edited kind across a reload", async () => {
    Drafts.setComposerDraftText(KEY, "note");
    attachAtCaret([file("f")], live().text.length);
    const corrupted = live().text.replace("t3-context://v1/file/f", "t3-context://v1/sidebar/f");
    Drafts.setComposerDraftText(KEY, corrupted);
    expect(live().attachments.map((attachment) => attachment.id)).toEqual(["f"]);
    await reloadDrafts();
    expect(live().text).toBe(corrupted);
    expect(live().attachments.map((attachment) => attachment.id)).toEqual(["f"]);
  });

  it("does not restore a saved question removed from the composer across a reload", async () => {
    const s = makeServer();
    await returned(s, NOTE, "fail");
    const text = `${NOTE}\n\nsecret question`;
    Drafts.setComposerDraftText(KEY, text);
    await reloadDrafts();
    expect(live().text).toBe(text);
    expect(messages()).toEqual([]);
  });

  it("shows and sends thread draft settings when a returned question loses its line", async () => {
    const s = makeServer();
    state.thread.runtimeMode = "approval-required";
    state.thread.interactionMode = "plan";
    state.thread.modelSelection = { instanceId: "codex", model: "gpt-5.4" };
    await returned(s, NOTE, "fail");
    // Another device widens the thread and changes its model and plan mode.
    state.thread.runtimeMode = "full-access";
    state.thread.interactionMode = "default";
    state.thread.modelSelection = { instanceId: "codex", model: "gpt-5.5" };
    const questionShown = displayed(s);
    expect(questionShown).toEqual({
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
    Drafts.setComposerDraftText(KEY, `${NOTE}\n\nsecret question`);
    const shown = displayed(s);
    expect(shown).toEqual({
      modelSelection: { instanceId: "codex", model: "gpt-5.5" },
      runtimeMode: "full-access",
      interactionMode: "default",
    });
    const r = await realSend(s);
    expect(r.side).toEqual([]);
    expect(r.main).toHaveLength(1);
    expect(r.main[0]).toMatchObject(shown);
  });

  it("clamps a returned question to the thread's current permission and shows draft settings without its line", async () => {
    const s = makeServer();
    state.thread.runtimeMode = "full-access";
    state.thread.interactionMode = "plan";
    state.thread.modelSelection = { instanceId: "codex", model: "gpt-5.4" };
    await returned(s, NOTE, "fail");
    // Another device narrows the thread and changes its model and plan mode.
    state.thread.runtimeMode = "approval-required";
    state.thread.interactionMode = "default";
    state.thread.modelSelection = { instanceId: "codex", model: "gpt-5.5" };
    expect(displayed(s)).toEqual({
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
    s.setNext("fail");
    const side = await realSend(s);
    expect(side.side[0]!.settings).toEqual({
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
    expect(live().text).toBe(`${NOTE}\n\n${Q}`);
    await reloadDrafts();
    expect(displayed(s)).toEqual({
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });

    Drafts.setComposerDraftText(KEY, "plain text");
    const shown = displayed(s);
    expect(shown).toEqual({
      modelSelection: { instanceId: "codex", model: "gpt-5.5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
    });
    const r = await realSend(s);
    expect(r.side).toEqual([]);
    expect(r.main[0]).toMatchObject(shown);
  });

  it("shows the same draft settings for an approval redirect without a question line", async () => {
    const s = makeServer();
    state.thread.runtimeMode = "approval-required";
    state.thread.interactionMode = "plan";
    state.thread.modelSelection = { instanceId: "codex", model: "gpt-5.4" };
    await returned(s, NOTE, "fail");
    state.thread.runtimeMode = "full-access";
    state.thread.interactionMode = "default";
    state.thread.modelSelection = { instanceId: "codex", model: "gpt-5.5" };
    Drafts.setComposerDraftText(KEY, `${NOTE}\n\nsecret question`);
    const shown = displayed(s);
    const beforeDispatch = rs.fn(async () => true);
    const r = await realSend(s, beforeDispatch);
    expect(beforeDispatch).toHaveBeenCalledOnce();
    expect(r.side).toEqual([]);
    expect(r.main).toHaveLength(1);
    expect(r.main[0]).toMatchObject(shown);
  });

  it("sends a pick to the draft only without a question line and leaves the saved entry alone", async () => {
    const s = makeServer();
    state.thread.runtimeMode = "approval-required";
    state.thread.interactionMode = "plan";
    const original = await returned(s, NOTE, "fail");
    const originalSettings = original.settings as { modelSelection: ModelSelection };
    state.thread.runtimeMode = "full-access";
    state.thread.interactionMode = "default";
    Drafts.setComposerDraftText(KEY, "note only");
    const pick: {
      modelSelection: ModelSelection;
      interactionMode: "default";
      runtimeMode: "full-access";
    } = {
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.5",
      },
      interactionMode: "default",
      runtimeMode: "full-access",
    };
    Drafts.updateComposerDraftSettings(KEY, pick);
    expect(messages().find(({ status }) => status === "shown")?.draft).toMatchObject({
      modelSelection: originalSettings.modelSelection,
      interactionMode: "plan",
      runtimeMode: "approval-required",
    });
    expect(live()).toMatchObject(pick);
    const shownWithoutLine = displayed(s);
    expect(shownWithoutLine).toMatchObject(pick);

    Drafts.setComposerDraftText(KEY, `${NOTE}\n\n${Q}`);
    expect(displayed(s)).toEqual({
      modelSelection: originalSettings.modelSelection,
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
    const r = await realSend(s);
    expect(r.side[0]!.ids.messageId).toBe(original.ids.messageId);
    expect(r.side[0]!.settings).toEqual({
      modelSelection: originalSettings.modelSelection,
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
  });

  it("matches the shown and sent settings for a freshly typed question with a note", async () => {
    const s = makeServer();
    const modelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.5",
    };
    Drafts.updateComposerDraftSettings(KEY, {
      modelSelection,
      interactionMode: "plan",
      runtimeMode: "approval-required",
    });
    Drafts.setComposerDraftText(KEY, `${NOTE}\n\n/side fresh secret`);
    const shown = displayed(s);
    expect(shown).toEqual({
      modelSelection,
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
    const r = await realSend(s);
    expect(r.side[0]!.settings).toEqual(shown);
    expect(live().text).toBe(NOTE);
  });

  it("keeps the saved question settings when an edited question stays after a late arrival", async () => {
    const s = makeServer();
    state.thread.runtimeMode = "full-access";
    state.thread.interactionMode = "plan";
    state.thread.modelSelection = { instanceId: "codex", model: "gpt-5.4" };
    const original = await returned(s, NOTE, "lostAck");
    state.thread.runtimeMode = "approval-required";
    state.thread.interactionMode = "default";
    state.thread.modelSelection = { instanceId: "codex", model: "gpt-5.5" };
    const beforeArrival = displayed(s);
    expect(beforeArrival).toEqual({
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
    Drafts.setComposerDraftText(KEY, `${NOTE}\n\n${Q} edited`);
    Drafts.settleSentSideMessage(KEY, original.ids.messageId as never, true);
    expect(messages()).toEqual([]);
    expect(live().text).toBe(`${NOTE}\n\n${Q} edited`);
    await reloadDrafts();
    expect(live().text).toBe(`${NOTE}\n\n${Q} edited`);
    const afterArrival = displayed(s);
    expect(afterArrival).toEqual(beforeArrival);
    const r = await realSend(s);
    expect(r.side[0]!.settings).toEqual(afterArrival);
    expect(r.side[0]!.ids.messageId).not.toBe(original.ids.messageId);
  });

  it("notifies settings subscribers only when the chosen settings change", async () => {
    const s = makeServer();
    state.thread.runtimeMode = "approval-required";
    state.thread.interactionMode = "plan";
    state.thread.modelSelection = { instanceId: "codex", model: "gpt-5.4" };
    await returned(s, NOTE, "fail");
    state.thread.runtimeMode = "full-access";
    state.thread.interactionMode = "default";
    state.thread.modelSelection = { instanceId: "codex", model: "gpt-5.5" };
    Drafts.setComposerDraftText(KEY, "note only");
    const notifications: unknown[] = [];
    const stop = appAtomRegistry.subscribe(
      Drafts.composerDraftSettingsAtom({
        draftKey: KEY,
        threadMode: state.thread.runtimeMode as RuntimeMode,
      }),
      (value) => notifications.push(value),
    );
    try {
      for (let index = 0; index < 10; index += 1)
        Drafts.setComposerDraftText(KEY, `${live().text}x`);
      expect(notifications).toHaveLength(0);
      Drafts.setComposerDraftText(KEY, `${live().text}\n\n/side secret question`);
      expect(notifications).toHaveLength(1);
      for (let index = 0; index < 10; index += 1)
        Drafts.setComposerDraftText(KEY, `${live().text}y`);
      expect(notifications).toHaveLength(1);
      Drafts.setComposerDraftText(KEY, "note only again");
      expect(notifications).toHaveLength(2);
    } finally {
      stop();
    }
  });

  it("lets a pick widen a returned question in a narrower thread", async () => {
    const s = makeServer();
    state.thread.runtimeMode = "approval-required";
    state.thread.interactionMode = "plan";
    await returned(s, NOTE, "fail");
    Drafts.updateComposerDraftSettings(KEY, { runtimeMode: "full-access" });
    expect(displayed(s)).toMatchObject({ runtimeMode: "full-access" });
    const r = await realSend(s);
    expect(r.side[0]!.settings).toMatchObject({ runtimeMode: "full-access" });
  });

  it("B: a Full-access pick made while the question line is hidden shows and sends Full access", async () => {
    const s = makeServer();
    state.thread.runtimeMode = "full-access";
    await returned(s, NOTE, "fail");
    state.thread.runtimeMode = "approval-required";
    expect(displayed(s)).toMatchObject({ runtimeMode: "approval-required" });
    Drafts.setComposerDraftText(KEY, NOTE);
    Drafts.updateComposerDraftSettings(KEY, { runtimeMode: "full-access" });
    expect(displayed(s)).toMatchObject({ runtimeMode: "full-access" });
    Drafts.setComposerDraftText(KEY, `${NOTE}\n\n${Q}`);
    expect(displayed(s)).toMatchObject({ runtimeMode: "full-access" });
    const r = await realSend(s);
    expect(r.side[0]!.settings).toMatchObject({ runtimeMode: "full-access" });
  });

  it("forgets an arrived edited question's settings once its marker is gone", async () => {
    const s = makeServer();
    state.thread.runtimeMode = "full-access";
    state.thread.interactionMode = "plan";
    state.thread.modelSelection = { instanceId: "codex", model: "gpt-5.4" };
    const original = await returned(s, NOTE, "lostAck");
    state.thread.runtimeMode = "approval-required";
    state.thread.interactionMode = "default";
    state.thread.modelSelection = { instanceId: "codex", model: "gpt-5.5" };
    Drafts.setComposerDraftText(KEY, `${NOTE}\n\n${Q} edited`);
    Drafts.settleSentSideMessage(KEY, original.ids.messageId as never, true);
    Drafts.setComposerDraftText(KEY, `${NOTE}\n\napps/side secret question edited`);
    expect(live().sideQuestionSettings).toBeDefined();
    Drafts.setComposerDraftText(KEY, NOTE);
    expect(live().sideQuestionSettings).toBeUndefined();
    Drafts.setComposerDraftText(KEY, `${NOTE}\n\n/side new question`);
    const shown = displayed(s);
    expect(shown).toEqual({
      modelSelection: { instanceId: "codex", model: "gpt-5.5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
    });
    const r = await realSend(s);
    expect(r.side[0]!.settings).toEqual(shown);
  });

  it("A restores both sides' returned questions one at a time without doubling text", async () => {
    const s = makeServer();
    const cloud = await returned(s, "cloud note", "fail", undefined, "/side cloud q");
    const env = EnvironmentId.make("secondary");
    await Drafts.archiveCloudComposerDrafts("acct", new Set([env]), [env]);
    const mine = await returned(s, "live note", "fail", undefined, "/side live q");
    await Drafts.restoreCloudComposerDrafts("acct");
    expect(live().text.match(/\/side live q/g)).toHaveLength(1);
    expect(live().text).not.toContain("/side cloud q");
    expect(live().text).toContain("live note");
    expect(live().text).toContain("cloud note");
    expect(messages().find((entry) => entry.messageId === mine.ids.messageId)?.status).toBe(
      "shown",
    );
    expect(messages().find((entry) => entry.messageId === cloud.ids.messageId)?.status).toBe(
      "unconfirmed",
    );
    Drafts.settleSentSideMessage(KEY, mine.ids.messageId as never, false);
    Drafts.settleSentSideMessage(KEY, cloud.ids.messageId as never, false);
    const r = await realSend(s);
    expect(r.main).toEqual([]);
    expect(r.side).toHaveLength(1);
    expect(r.side[0]!.ids.messageId).toBe(mine.ids.messageId);
    expect(r.side[0]!.text).toBe("live q");
    Drafts.settleSentSideMessage(KEY, mine.ids.messageId as never, true);
    Drafts.settleSentSideMessage(KEY, cloud.ids.messageId as never, false);
    expect(live().text.match(/\/side cloud q/g)).toHaveLength(1);
    expect(live().text).not.toContain("/side live q");
    const r2 = await realSend(s);
    expect(r2.side).toHaveLength(1);
    expect(r2.side[0]!.ids.messageId).toBe(cloud.ids.messageId);
    expect(r2.side[0]!.text).toBe("cloud q");
  });

  it("A restore brings back only the archived question once with its own IDs", async () => {
    const s = makeServer();
    const cloud = await returned(s, "cloud note", "fail", undefined, "/side cloud q");
    const env = EnvironmentId.make("secondary");
    await Drafts.archiveCloudComposerDrafts("acct", new Set([env]), [env]);
    await Drafts.restoreCloudComposerDrafts("acct");
    expect(live().text).toBe("cloud note");
    expect(messages()).toMatchObject([
      { ...cloud.ids, status: "unconfirmed", draft: { text: "/side cloud q" } },
    ]);
    Drafts.settleSentSideMessage(KEY, cloud.ids.messageId as never, false);
    expect(live().text).toBe("cloud note\n\n/side cloud q");
    const r = await realSend(s);
    expect(r.side).toHaveLength(1);
    expect(r.side[0]!.ids.messageId).toBe(cloud.ids.messageId);
    expect(r.side[0]!.text).toBe("cloud q");
  });

  it("A keeps unrelated inline /side text ordinary across sign-out", async () => {
    const s = makeServer();
    await returned(s, NOTE, "fail");
    Drafts.setComposerDraftText(KEY, "please review the /side command docs");
    const env = EnvironmentId.make("secondary");
    await Drafts.archiveCloudComposerDrafts("acct", new Set([env]), [env]);
    await Drafts.restoreCloudComposerDrafts("acct");
    expect(live().sideQuestionSettings).toBeUndefined();
    const r = await realSend(s);
    expect(r.main.map((m) => m.text)).toEqual(["please review the /side command docs"]);
    expect(r.side).toEqual([]);
  });

  it("A keeps a glued returned question refused across sign-out", async () => {
    const s = makeServer();
    await returned(s, NOTE, "fail");
    Drafts.setComposerDraftText(KEY, `${NOTE} ${Q}`);
    const env = EnvironmentId.make("secondary");
    await Drafts.archiveCloudComposerDrafts("acct", new Set([env]), [env]);
    await Drafts.restoreCloudComposerDrafts("acct");
    const r = await realSend(s);
    expect(r.main).toEqual([]);
    expect(r.side).toEqual([]);
    expect(Alert.alert).toHaveBeenCalled();
  });

  it("a draft saved after a restore reads with the schema of 3e89ed72d3e", async () => {
    const s = makeServer();
    await returned(s, "cloud note", "fail", undefined, "/side cloud q");
    Drafts.setComposerDraftText(KEY, "cloud note\n\n/side cloud q edited");
    const env = EnvironmentId.make("secondary");
    await Drafts.archiveCloudComposerDrafts("acct", new Set([env]), [env]);
    await Drafts.restoreCloudComposerDrafts("acct");
    await Drafts.flushComposerDrafts();
    const saved = Schema.decodeUnknownSync(persistedAt3e89ed)(JSON.parse(fileMocks.getDocument()));
    expect(saved.drafts[KEY]?.sentSideMessages).toEqual([
      expect.objectContaining({
        draft: expect.objectContaining({
          text: "/side cloud q edited",
          modelSelection: expect.objectContaining({ instanceId: "codex", model: "gpt-5.4" }),
          runtimeMode: "full-access",
          interactionMode: "default",
        }),
      }),
    ]);
  });

  it("fills a restored question's settings from the draft", async () => {
    Drafts.updateComposerDraftSettings(KEY, {
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
    Drafts.setComposerDraftText(KEY, "/side fresh question");
    const env = EnvironmentId.make("secondary");
    await Drafts.archiveCloudComposerDrafts("acct", new Set([env]), [env]);
    await Drafts.restoreCloudComposerDrafts("acct");
    expect(messages()).toMatchObject([
      {
        status: "shown",
        draft: {
          text: "/side fresh question",
          modelSelection: { instanceId: "codex", model: "gpt-5.5" },
          runtimeMode: "approval-required",
          interactionMode: "plan",
        },
      },
    ]);
  });

  it("keeps a restored question as text when its settings are unknown", async () => {
    Drafts.setComposerDraftText(KEY, "/side fresh question");
    const env = EnvironmentId.make("secondary");
    await Drafts.archiveCloudComposerDrafts("acct", new Set([env]), [env]);
    await Drafts.restoreCloudComposerDrafts("acct");
    expect(live().text).toBe("/side fresh question");
    expect(messages()).toEqual([]);
    await Drafts.flushComposerDrafts();
    expect(() =>
      Schema.decodeUnknownSync(persistedAt3e89ed)(JSON.parse(fileMocks.getDocument())),
    ).not.toThrow();
  });

  it("A keeps an unsent archived question below a live unsent question with its files and context", async () => {
    const s = makeServer();
    const env = EnvironmentId.make("secondary");
    const record = {
      version: 1 as const,
      kind: "thread" as const,
      contextId: ComposerContextId.make("a-ctx"),
      label: "A thread",
      environmentId: EnvironmentId.make("e"),
      threadId: ThreadId.make("ta"),
      title: "A thread",
    };
    const chip = formatComposerContextReference(record);
    Drafts.setComposerDraftText(KEY, `/side question A ${chip}`);
    Drafts.setComposerDraftContext(KEY, { version: 1, records: [record] });
    attachAtCaret([file("a-file")], live().text.length);
    await Drafts.archiveCloudComposerDrafts("acct", new Set([env]), [env]);
    Drafts.setComposerDraftText(KEY, "/side question B");
    await Drafts.restoreCloudComposerDrafts("acct");
    expect(live().text).toContain("/side question B");
    expect(live().text).toContain("/side question A");
    expect(live().text.indexOf("/side question B")).toBeLessThan(
      live().text.indexOf("/side question A"),
    );
    expect(messages()).toEqual([]);
    expect(live().attachments.map((attachment) => attachment.id)).toContain("a-file");
    expect(live().context?.records.map((entry) => entry.contextId)).toContain("a-ctx");
    s.setNext("ok");
    const r = await realSend(s);
    expect(r.main).toEqual([]);
    expect(r.side).toHaveLength(1);
    expect(r.side[0]!.text).toContain("question B");
    expect(r.side[0]!.text).toContain("question A");
    expect(r.side[0]!.attachments).toContain("uploaded-a-file");
    expect(r.side[0]!.context).toContain("a-ctx");
  });

  it("A joins both notes and keeps both unsent questions", async () => {
    const s = makeServer();
    const env = EnvironmentId.make("secondary");
    Drafts.setComposerDraftText(KEY, "note A\n\n/side question A");
    await Drafts.archiveCloudComposerDrafts("acct", new Set([env]), [env]);
    Drafts.setComposerDraftText(KEY, "note B\n\n/side question B");
    await Drafts.restoreCloudComposerDrafts("acct");
    expect(live().text).toBe("note B\n\nnote A\n\n/side question B\n\n/side question A");
    expect(messages()).toEqual([]);
    s.setNext("ok");
    const r = await realSend(s);
    expect(r.main).toEqual([]);
    expect(r.side[0]!.text).toContain("question B");
    expect(r.side[0]!.text).toContain("question A");
  });

  it("A keeps an equal note once when joining an unsent archived question", async () => {
    const env = EnvironmentId.make("secondary");
    Drafts.setComposerDraftText(KEY, "same note\n\n/side question A");
    await Drafts.archiveCloudComposerDrafts("acct", new Set([env]), [env]);
    Drafts.setComposerDraftText(KEY, "same note\n\n/side question B");
    await Drafts.restoreCloudComposerDrafts("acct");
    expect(live().text).toBe("same note\n\n/side question B\n\n/side question A");
    expect(live().text.match(/same note/g)).toHaveLength(1);
  });

  it("A joined question uses the live model and plan mode but the narrower archived permission", async () => {
    const s = makeServer();
    const env = EnvironmentId.make("secondary");
    Drafts.updateComposerDraftSettings(KEY, { runtimeMode: "approval-required" });
    Drafts.setComposerDraftText(KEY, "/side question A");
    await Drafts.archiveCloudComposerDrafts("acct", new Set([env]), [env]);
    Drafts.updateComposerDraftSettings(KEY, {
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
      runtimeMode: "full-access",
      interactionMode: "plan",
    });
    Drafts.setComposerDraftText(KEY, "/side question B");
    await Drafts.restoreCloudComposerDrafts("acct");
    expect(live().text).toBe("/side question B\n\n/side question A");
    expect(messages()).toEqual([]);
    expect(displayed(s)).toMatchObject({
      modelSelection: { instanceId: "codex", model: "gpt-5.5" },
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
  });

  it("A keeps an archived approval-required choice when its question stays as text", async () => {
    const s = makeServer();
    const env = EnvironmentId.make("secondary");
    Drafts.updateComposerDraftSettings(KEY, { runtimeMode: "approval-required" });
    Drafts.setComposerDraftText(KEY, "/side question A");
    await Drafts.archiveCloudComposerDrafts("acct", new Set([env]), [env]);
    Drafts.updateComposerDraftSettings(KEY, {
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
      runtimeMode: "full-access",
      interactionMode: "plan",
    });
    Drafts.setComposerDraftText(KEY, "live note");
    await Drafts.restoreCloudComposerDrafts("acct");
    expect(live().text).toBe("live note\n\n/side question A");
    expect(messages()).toEqual([]);
    expect(live().sideQuestionSettings).toMatchObject({ runtimeMode: "approval-required" });
    expect(displayed(s).runtimeMode).toBe("approval-required");
  });

  const restoreEnvironment = EnvironmentId.make("secondary");
  const signOut = () =>
    Drafts.archiveCloudComposerDrafts("acct", new Set([restoreEnvironment]), [restoreEnvironment]);
  const signIn = () => Drafts.restoreCloudComposerDrafts("acct");

  it("A joined question keeps the returned question's narrower permission", async () => {
    const s = makeServer();
    Drafts.setComposerDraftText(KEY, "/side question A");
    await signOut();
    state.thread.runtimeMode = "approval-required";
    await returned(s, "", "fail", undefined, "/side question B");
    state.thread.runtimeMode = "full-access";
    await signIn();
    expect(live().text).toBe("/side question B\n\n/side question A");
    expect(displayed(s).runtimeMode).toBe("approval-required");
    const r = await realSend(s);
    expect(r.side).toHaveLength(1);
    expect(r.side[0]!.settings).toMatchObject({ runtimeMode: "approval-required" });
  });

  it("A joined question takes the archived question's permission when it is narrower", async () => {
    const s = makeServer();
    Drafts.updateComposerDraftSettings(KEY, { runtimeMode: "approval-required" });
    Drafts.setComposerDraftText(KEY, "/side question A");
    await signOut();
    await returned(s, "", "fail", undefined, "/side question B");
    await signIn();
    expect(displayed(s).runtimeMode).toBe("approval-required");
    const r = await realSend(s);
    expect(r.side[0]!.settings).toMatchObject({ runtimeMode: "approval-required" });
  });

  it("A keeps an edited returned question's permission when signing in restores a note", async () => {
    const s = makeServer();
    Drafts.setComposerDraftText(KEY, "cloud note");
    await signOut();
    state.thread.runtimeMode = "approval-required";
    await returned(s, "", "fail", undefined, "/side question B");
    state.thread.runtimeMode = "full-access";
    Drafts.setComposerDraftText(KEY, "/side question B edited");
    await signIn();
    expect(live().text).toBe("cloud note\n\n/side question B edited");
    const r = await realSend(s);
    expect(r.side[0]!.settings).toMatchObject({ runtimeMode: "approval-required" });
  });

  it("A keeps a glued returned question refused when signing in restores a note", async () => {
    const s = makeServer();
    Drafts.setComposerDraftText(KEY, "cloud note");
    await signOut();
    await returned(s, NOTE, "fail");
    Drafts.setComposerDraftText(KEY, `${NOTE} ${Q}`);
    await signIn();
    const r = await realSend(s);
    expect(r.main).toEqual([]);
    expect(r.side).toEqual([]);
    expect(Alert.alert).toHaveBeenCalled();
  });

  it("A joined question uses the shown question's permission, not one kept from an earlier question", async () => {
    const s = makeServer();
    Drafts.setComposerDraftText(KEY, "/side question A");
    await signOut();
    Drafts.setComposerDraftText(KEY, "/side first");
    s.setNext("hold");
    const first = realSend(s);
    await s.waitForCall(1);
    state.thread.runtimeMode = "approval-required";
    Drafts.setComposerDraftText(KEY, "/side second");
    s.setNext("hold");
    const second = realSend(s);
    await s.waitForCall(2);
    s.release("lostAck");
    await first;
    s.release("fail");
    await second;
    Drafts.setComposerDraftText(KEY, "/side first edited");
    Drafts.settleSentSideMessage(KEY, s.calls[0]!.ids.messageId as never, true);
    Drafts.settleSentSideMessage(KEY, s.calls[1]!.ids.messageId as never, false);
    state.thread.runtimeMode = "full-access";
    expect(live().text).toContain("/side second");
    expect(live().sideQuestionSettings).toMatchObject({ runtimeMode: "full-access" });
    expect(displayed(s).runtimeMode).toBe("approval-required");
    await signIn();
    expect(live().text).toContain("/side question A");
    expect(displayed(s).runtimeMode).toBe("approval-required");
    const r = await realSend(s);
    expect(r.side[0]!.settings).toMatchObject({ runtimeMode: "approval-required" });
  });

  /** A returned question whose image has no chip in the text, so removing it keeps the text. */
  async function returnedWithImage(server: ReturnType<typeof makeServer>) {
    Drafts.appendComposerDraftAttachments(KEY, [image("image-b")]);
    Drafts.setComposerDraftText(KEY, "/side question B");
    server.setNext("fail");
    const sent = await realSend(server);
    expect(sent.side[0]!.attachments).toEqual(["uploaded-image-b"]);
    expect(live().text).toBe("/side question B");
    return sent.side[0]!;
  }

  it("A does not bring a removed image back when signing in joins the live question", async () => {
    const s = makeServer();
    Drafts.setComposerDraftText(KEY, "cloud note");
    await signOut();
    state.thread.runtimeMode = "approval-required";
    await returnedWithImage(s);
    state.thread.runtimeMode = "full-access";
    Drafts.removeComposerDraftAttachment(KEY, "image-b");
    await signIn();
    expect(live().text).toBe("cloud note\n\n/side question B");
    expect(live().attachments).toEqual([]);
    expect(messages()).toEqual([]);
    const r = await realSend(s);
    expect(r.side[0]).toMatchObject({
      attachments: [],
      settings: { runtimeMode: "approval-required" },
    });
  });

  it("A does not bring a removed image back across sign-out and sign-in", async () => {
    const s = makeServer();
    state.thread.runtimeMode = "approval-required";
    const sent = await returnedWithImage(s);
    state.thread.runtimeMode = "full-access";
    Drafts.removeComposerDraftAttachment(KEY, "image-b");
    await signOut();
    await signIn();
    expect(live().text).toBe("/side question B");
    expect(live().attachments).toEqual([]);
    expect(messages().flatMap((entry) => entry.draft.attachments)).toEqual([]);
    const r = await realSend(s);
    expect(r.side[0]).toMatchObject({
      attachments: [],
      settings: { runtimeMode: "approval-required" },
    });
    expect(r.side[0]!.ids.messageId).not.toBe(sent.ids.messageId);
  });

  it("A keeps an archived edited question on screen with new IDs and no duplicate", async () => {
    const s = makeServer();
    const cloud = await returned(s, "cloud note", "fail", undefined, "/side cloud q");
    Drafts.setComposerDraftText(KEY, "cloud note\n\n/side cloud q edited");
    const env = EnvironmentId.make("secondary");
    await Drafts.archiveCloudComposerDrafts("acct", new Set([env]), [env]);
    await Drafts.restoreCloudComposerDrafts("acct");
    expect(live().text).toBe("cloud note\n\n/side cloud q edited");
    expect(messages()).toHaveLength(1);
    expect(messages()[0]!.status).toBe("shown");
    expect(messages()[0]!.messageId).not.toBe(cloud.ids.messageId);
    expect(messages()[0]!.draft.text).toBe("/side cloud q edited");
    const restoredId = messages()[0]!.messageId;
    Drafts.settleSentSideMessage(KEY, restoredId, false);
    expect(live().text.match(/\/side cloud q edited/g)).toHaveLength(1);
    const r = await realSend(s);
    expect(r.side).toHaveLength(1);
    expect(r.side[0]!.ids.messageId).toBe(restoredId);
    expect(r.side[0]!.text).toBe("cloud q edited");
  });

  it("D refuses a glued question after its original arrived late", async () => {
    const s = makeServer();
    const original = await returned(s, NOTE, "lostAck");
    Drafts.setComposerDraftText(KEY, `${NOTE} ${Q}`);
    Drafts.settleSentSideMessage(KEY, original.ids.messageId as never, true);
    const r = await realSend(s);
    expect(r.main).toEqual([]);
    expect(r.side).toEqual([]);
    expect(live().text).toBe(`${NOTE} ${Q}`);
    expect(Alert.alert).toHaveBeenCalled();
  });

  it("D refuses an edited glued question after its original arrived late", async () => {
    const s = makeServer();
    const original = await returned(s, NOTE, "lostAck");
    Drafts.setComposerDraftText(KEY, `${NOTE}\n\n${Q} edited`);
    Drafts.settleSentSideMessage(KEY, original.ids.messageId as never, true);
    Drafts.setComposerDraftText(KEY, `${NOTE} ${Q} edited`);
    const r = await realSend(s);
    expect(r.main).toEqual([]);
    expect(r.side).toEqual([]);
    expect(Alert.alert).toHaveBeenCalled();
  });

  it.each(["side chat", "server without side chats"] as const)(
    "C sends lower-line /side text to main when side chats cannot start (%s)",
    async (reason) => {
      if (reason === "side chat") {
        state.thread.lineage = {
          rootThreadId: "root",
          parentThreadId: "root",
          relationshipToParent: null,
          sideChat: true,
        } as never;
      } else {
        state.serverConfig = {
          ...(state.serverConfig as object),
          environment: { capabilities: { sideChats: false } },
        } as ServerConfig;
      }
      const s = makeServer();
      Drafts.setComposerDraftText(KEY, "explain this:\n/side is a command");
      const r = await realSend(s);
      expect(r.main.map((m) => m.text)).toEqual(["explain this:\n/side is a command"]);
      expect(r.side).toEqual([]);
    },
  );

  it("C still refuses a /side command when side chats cannot start", async () => {
    state.thread.lineage = {
      rootThreadId: "root",
      parentThreadId: "root",
      relationshipToParent: null,
      sideChat: true,
    } as never;
    const s = makeServer();
    Drafts.setComposerDraftText(KEY, "/side is a command");
    const r = await realSend(s);
    expect(r.main).toEqual([]);
    expect(r.side).toEqual([]);
    expect(Alert.alert).toHaveBeenCalled();
  });

  it("C still refuses lower-line /side text when a returned question exists", async () => {
    const s = makeServer();
    await returned(s, "note", "fail");
    state.thread.lineage = {
      rootThreadId: "root",
      parentThreadId: "root",
      relationshipToParent: null,
      sideChat: true,
    } as never;
    Drafts.setComposerDraftText(KEY, "explain this:\n/side is a command");
    rs.mocked(Alert.alert).mockClear();
    const r = await realSend(s);
    expect(r.main).toEqual([]);
    expect(r.side).toEqual([]);
    expect(Alert.alert).toHaveBeenCalled();
  });

  it("C still refuses lower-line /side text when side question settings exist", async () => {
    const s = makeServer();
    const original = await returned(s, NOTE, "lostAck");
    Drafts.setComposerDraftText(KEY, `${NOTE}\n\n${Q} edited`);
    Drafts.settleSentSideMessage(KEY, original.ids.messageId as never, true);
    expect(live().sideQuestionSettings).toBeDefined();
    state.thread.lineage = {
      rootThreadId: "root",
      parentThreadId: "root",
      relationshipToParent: null,
      sideChat: true,
    } as never;
    Drafts.setComposerDraftText(KEY, "explain this:\n/side is a command");
    rs.mocked(Alert.alert).mockClear();
    const r = await realSend(s);
    expect(r.main).toEqual([]);
    expect(r.side).toEqual([]);
    expect(Alert.alert).toHaveBeenCalled();
  });

  it("keeps the safety stop and the edited text across a reload", async () => {
    const s = makeServer();
    await returned(s, NOTE, "fail");
    Drafts.setComposerDraftText(KEY, `${NOTE}\n\napps/side secret question`);
    await Drafts.flushComposerDrafts();
    Drafts.resetComposerDraftsLoadState();
    appAtomRegistry.set(Drafts.composerDraftsAtom, {});
    Drafts.ensureComposerDraftsLoaded();
    await Drafts.waitForComposerDraftsLoaded();
    const r = await realSend(s);
    expect(r.side).toEqual([]);
    expect(r.main).toEqual([]);
    expect(live().text).toBe(`${NOTE}\n\napps/side secret question`);
  });
});

function mulberry32(seed: number) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function reloadDrafts() {
  await Drafts.flushComposerDrafts();
  Drafts.resetComposerDraftsLoadState();
  appAtomRegistry.set(Drafts.composerDraftsAtom, {});
  Drafts.ensureComposerDraftsLoaded();
  await Drafts.waitForComposerDraftsLoaded();
}

const HISTORY_SEED = Number(process.env.SIDE_HISTORY_SEED ?? 1);
const HISTORY_COUNT = Number(process.env.SIDE_HISTORY_COUNT ?? 250);

function plainQuestionText(text: string): string {
  return replaceComposerContextReferences(text, () => " ").replace(/\[[^\]\n]*\]\([^)\n]*\)/g, " ");
}

function questionTokens(text: string): ReadonlyArray<string> {
  return [...plainQuestionText(text).matchAll(/Q\d+/g)].map((match) => match[0]!);
}

function referenceAttachmentIds(text: string, draft: Drafts.ComposerDraft): ReadonlySet<string> {
  const records = new Map(
    (draft.context?.records ?? []).map((record) => [record.contextId, record]),
  );
  const ids = new Set<string>();
  for (const reference of collectComposerContextReferences(text)) {
    const record = records.get(reference.contextId);
    if (record && "attachmentId" in record) ids.add(record.attachmentId);
    else if (draft.attachments.some((attachment) => attachment.id === reference.contextId))
      ids.add(reference.contextId);
  }
  return ids;
}

describe("random side-question histories", () => {
  // oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- The seeded history sweep's size comes from SIDE_HISTORY_COUNT and can exceed the default per-test timeout.
  it(`seed ${HISTORY_SEED} x ${HISTORY_COUNT}`, { timeout: 900_000 }, async () => {
    const rnd = mulberry32(HISTORY_SEED);
    const pick = <A>(items: ReadonlyArray<A>): A => items[Math.floor(rnd() * items.length)]!;
    const int = (limit: number) => Math.floor(rnd() * limit);

    const NOTES = [
      "note for later",
      "check src/sidebar.tsx",
      "apps/side-panel is broken",
      "explain /side to me",
      "remember /btw later",
      "שלום עולם",
      "emoji 😀 here",
      "line one\nline two",
      "/review this",
      "fix lib/btwHelpers.ts",
      "",
    ];
    const INSERTS = [
      " more",
      "x",
      " ",
      "\n",
      "\n\n",
      "/side",
      "/btw",
      "/side ",
      " /side x",
      "/sidebar",
      "src/side.ts",
      "😀",
      "שלום",
      "?",
      "/review",
      "\n\n/side other",
      "SIDE",
      "/SIDE ",
    ];
    const MARKERS = ["/side", "/btw", "/SIDE", "/Btw"];

    for (let history = 0; history < HISTORY_COUNT; history += 1) {
      resetWorld();
      await Drafts.waitForComposerDraftsLoaded();
      const server = makeServer();
      const trace: string[] = [];
      let tokenN = 0;
      let fileN = 0;
      const tokens = new Set<string>();
      const cloudQuestionPrompts = new Set<string>();
      const undoRestoredPrompts = new Set<string>();
      const textHistory: string[] = [];
      const removedFiles = new Set<string>();
      // The permission each question last went out with; a pick by the user replaces it.
      const questionModes = new Map<string, string>();
      let checkedCalls = 0;
      const screenQuestionTokens = () =>
        questionTokens(splitSideQuestion(live().text)?.question ?? "");
      const checkSentQuestions = () => {
        for (const call of server.calls.slice(checkedCalls)) {
          const mode = (call.settings as { runtimeMode: string }).runtimeMode;
          for (const token of questionTokens(call.text)) {
            if (questionModes.get(token) === "approval-required" && mode === "full-access")
              fail("question-sent-with-wider-permission", { token, call });
            questionModes.set(token, mode);
          }
          for (const id of removedFiles)
            if (call.attachments.includes(`uploaded-${id}`))
              fail("removed-file-sent", { id, call });
        }
        checkedCalls = server.calls.length;
      };
      const checkRemovedFiles = () => {
        // The shown entry still describes what was sent; the screen decides what goes out next.
        const waiting = messages().filter((message) => message.status !== "shown");
        for (const id of removedFiles)
          if (
            [live(), ...waiting.map((message) => message.draft)].some((draft) =>
              draft.attachments.some((attachment) => attachment.id === id),
            )
          )
            fail("removed-file-came-back", { id, text: live().text, messages: messages() });
      };
      /** An image without a chip: removing it leaves the text as it was. */
      const attachPlainImage = () => {
        const id = `i${fileN++}`;
        Drafts.appendComposerDraftAttachments(KEY, [image(id)]);
      };
      const removeReturnedFile = () => {
        const returnedFiles =
          messages().find((message) => message.status === "shown")?.draft.attachments ?? [];
        const onScreen = live().attachments.filter((attachment) =>
          returnedFiles.some((returnedFile) => returnedFile.id === attachment.id),
        );
        if (onScreen.length === 0) return;
        const { id } = pick(onScreen);
        Drafts.removeComposerDraftAttachment(KEY, id);
        removedFiles.add(id);
        trace.push(`removeFile ${id} -> ${JSON.stringify(live().text)}`);
      };
      const changeThreadMode = () => {
        state.thread.runtimeMode = pick(["approval-required", "full-access"] as const);
        trace.push(`thread mode ${state.thread.runtimeMode}`);
      };
      const fail = (kind: string, detail: unknown): never => {
        throw new Error(
          `history ${history} (seed ${HISTORY_SEED}): ${kind}: ${JSON.stringify(
            detail,
          )}\n${trace.join("\n")}`,
        );
      };
      const nextToken = (prefix: string) => {
        const token = `${prefix}${tokenN++}`;
        tokens.add(token);
        return token;
      };
      const visible = (token: string) =>
        live().text.includes(token) ||
        messages().some(
          (message) => message.status !== "shown" && message.draft.text.includes(token),
        ) ||
        [...server.ran.values()].some((text) => text.includes(token)) ||
        state.enqueue.mock.calls.some((call) => (call[0] as { text: string }).text.includes(token));
      const fileAccounted = (id: string) =>
        live().attachments.some((attachment) => attachment.id === id) ||
        messages().some(
          (message) =>
            message.status !== "shown" &&
            message.draft.attachments.some((attachment) => attachment.id === id),
        ) ||
        server.calls.some((call) => call.attachments.includes(`uploaded-${id}`)) ||
        state.enqueue.mock.calls.some((call) =>
          (call[0] as { attachments: ReadonlyArray<{ id: string }> }).attachments.some(
            (attachment) => attachment.id === id,
          ),
        );
      const uiAttach = (files: DraftComposerAttachment[], at: number) => {
        const text = live().text;
        Drafts.appendComposerDraftAttachments(KEY, files, {
          appendReference: true,
          skipImageReferencesWithoutText: true,
          insertion: { text, start: at, end: at },
        });
      };
      const safetyStopExpected = (draft: Drafts.ComposerDraft) => {
        const split = splitSideQuestion(draft.text);
        const shown = draft.sentSideMessages?.find((entry) => entry.status === "shown");
        if (split || !hasInlineSideMarker(draft.text)) return false;
        return (
          (shown !== undefined && savedQuestionStillInText(draft.text, shown)) ||
          draft.sideQuestionSettings !== undefined
        );
      };

      const sameSettings = (
        left: { modelSelection?: unknown; runtimeMode?: unknown; interactionMode?: unknown },
        right: { modelSelection?: unknown; runtimeMode?: unknown; interactionMode?: unknown },
      ) =>
        left.runtimeMode === right.runtimeMode &&
        left.interactionMode === right.interactionMode &&
        JSON.stringify(left.modelSelection) === JSON.stringify(right.modelSelection);

      const verifySend = (
        before: Drafts.ComposerDraft,
        shownBefore: ReturnType<typeof displayed>,
        sideBefore: number,
        mainBefore: number,
        outcome: Outcome,
        beforeDispatch?: ReturnType<typeof rs.fn>,
        typedDuring = false,
      ) => {
        const after = live();
        const side = server.calls.slice(sideBefore);
        const main = state.enqueue.mock.calls.slice(mainBefore).map(
          (call) =>
            call[0] as {
              text: string;
              attachments: ReadonlyArray<{ id: string }>;
              modelSelection?: unknown;
              runtimeMode?: unknown;
              interactionMode?: unknown;
            },
        );
        const split = splitSideQuestion(before.text);
        const shownEntry = before.sentSideMessages?.find((entry) => entry.status === "shown");
        if (server.ignored.length > 0) fail("ignored-edited-under-old-id", server.ignored);
        if (split) {
          if (main.length > 0) fail("question-line-reached-main", { before: before.text, main });
          if (side.length > 1) fail("more-than-one-side-send", side);
          if (beforeDispatch?.mock.calls.length)
            fail("side-question-answered-approval", beforeDispatch.mock.calls);
          if (side.length === 1) {
            const call = side[0]!;
            if (!sameSettings(call.settings as never, shownBefore))
              fail("side-settings-not-shown", {
                before: before.text,
                shownBefore,
                sent: call.settings,
              });
            const prompt = parseSideChatCommand(split.question)?.prompt ?? "";
            const qRefs = referenceAttachmentIds(split.question, before);
            const nRefs = referenceAttachmentIds(split.note, before);
            const savedIds = new Set(
              shownEntry?.draft.attachments.map((attachment) => attachment.id) ?? [],
            );
            const hasNote = split.note.trim().length > 0;
            const expectedQ = before.attachments
              .filter(
                (attachment) =>
                  qRefs.has(attachment.id) ||
                  (!nRefs.has(attachment.id) && (savedIds.has(attachment.id) || !hasNote)),
              )
              .map((attachment) => `uploaded-${attachment.id}`)
              .sort();
            const expectedN = before.attachments
              .filter(
                (attachment) =>
                  nRefs.has(attachment.id) ||
                  (!qRefs.has(attachment.id) && !savedIds.has(attachment.id) && hasNote),
              )
              .map((attachment) => attachment.id)
              .sort();
            if (prompt.length > 0 && call.text !== prompt)
              fail("side-text-not-shown-question", { before: before.text, prompt, call });
            if (JSON.stringify([...call.attachments].sort()) !== JSON.stringify(expectedQ))
              fail("side-attachments-wrong-part", {
                before: before.text,
                call: call.attachments,
                expectedQ,
              });
            const qContext = new Set(
              collectComposerContextReferences(split.question)
                .map((reference) => reference.contextId)
                .filter((id) => before.context?.records.some((record) => record.contextId === id)),
            );
            for (const id of qContext)
              if (!call.context.includes(id))
                fail("question-context-missing", { id, before: before.text, call });
            const nOnly = new Set(
              collectComposerContextReferences(split.note)
                .map((reference) => reference.contextId)
                .filter(
                  (id) =>
                    !qContext.has(id) &&
                    before.context?.records.some((record) => record.contextId === id),
                ),
            );
            for (const id of nOnly)
              if (call.context.includes(id))
                fail("note-context-on-side", { id, before: before.text, call });
            if (!typedDuring && outcome === "ok") {
              if (after.text !== split.note)
                fail("composer-after-side-send", { before: before.text, after: after.text });
              if (
                JSON.stringify(after.attachments.map((a) => a.id).sort()) !==
                JSON.stringify(expectedN)
              )
                fail("composer-note-attachments", {
                  after: after.attachments.map((a) => a.id),
                  expectedN,
                });
            }
            if (!typedDuring && (outcome === "fail" || outcome === "lostAck")) {
              const returned = split.note ? `${split.note}\n\n${split.question}` : split.question;
              if (after.text !== returned)
                fail("returned-question-text", {
                  before: before.text,
                  after: after.text,
                  returned,
                  messages: messages().map((entry) => [
                    entry.status,
                    entry.messageId,
                    entry.draft.text,
                  ]),
                  call: side[0],
                });
              const afterIds = after.attachments.map((a) => a.id).sort();
              const beforeIds = before.attachments.map((a) => a.id).sort();
              if (JSON.stringify(afterIds) !== JSON.stringify(beforeIds))
                fail("returned-question-files", { afterIds, beforeIds });
            }
          } else if (side.length === 0) {
            if (outcome !== "fail" && outcome !== "lostAck" && outcome !== "ok")
              fail("no-side-send-for-question", { before: before.text });
            if (after.text !== before.text && !typedDuring)
              fail("refused-question-changed-text", { before: before.text, after: after.text });
          }
        } else {
          if (side.length > 0)
            fail("side-send-without-question-line", { before: before.text, side });
          const safety = safetyStopExpected(before);
          if (safety) {
            if (main.length > 0) fail("safety-stop-reached-main", { before: before.text, main });
            if (beforeDispatch?.mock.calls.length)
              fail("safety-stop-answered-approval", beforeDispatch.mock.calls);
            if (after.text !== before.text)
              fail("safety-stop-changed-text", { before: before.text, after: after.text });
            if (rs.mocked(Alert.alert).mock.calls.length === 0)
              fail("safety-stop-without-alert", before.text);
          } else if (before.text.trim().length > 0 || before.attachments.length > 0) {
            if (!typedDuring && main.length !== 1)
              fail("ordinary-send-not-main", { before: before.text, main });
            if (main.length === 1) {
              const sent = main[0]!;
              if (!sameSettings(sent, shownBefore))
                fail("main-settings-not-shown", {
                  before: before.text,
                  shownBefore,
                  sent,
                });
              if (sent.text !== trimMessageText(before.text))
                fail("main-text-not-shown", { before: before.text, sent });
              if (splitSideQuestion(sent.text) !== null) fail("main-text-has-question-line", sent);
              const sentIds = sent.attachments.map((a) => a.id).sort();
              const beforeIds = before.attachments.map((a) => a.id).sort();
              if (JSON.stringify(sentIds) !== JSON.stringify(beforeIds))
                fail("main-attachments-not-shown", { sentIds, beforeIds });
              if (
                shownEntry &&
                messages().some((entry) => entry.messageId === shownEntry.messageId)
              )
                fail("saved-entry-kept-after-main-send", {
                  before: before.text,
                  messages: messages().map((entry) => entry.messageId),
                });
              if (
                beforeDispatch &&
                beforeDispatch.mock.calls.length !== 1 &&
                before.text.trim().length > 0
              )
                fail("approval-callback-not-called", {
                  before: before.text,
                  calls: beforeDispatch.mock.calls,
                });
            }
          } else if (main.length > 0) {
            if (main[0]!.text !== "" || main[0]!.attachments.length !== 0)
              fail("empty-send-not-empty", main[0]);
          }
        }
        if (main.length > 0 && splitSideQuestion(main[0]!.text) !== null)
          fail("main-text-has-question-line", main[0]!.text);
      };

      try {
        const steps = 6 + int(10);
        for (let step = 0; step < steps; step += 1) {
          const before = live();
          const splitBefore = splitSideQuestion(before.text);
          const texts = [...tokens].filter(visible);
          const filesBefore = [
            ...new Set([
              ...before.attachments.map((a) => a.id),
              ...messages()
                .filter((message) => message.status !== "shown")
                .flatMap((message) => message.draft.attachments.map((a) => a.id)),
            ]),
          ];
          const sideBefore = server.calls.length;
          const mainBefore = state.enqueue.mock.calls.length;
          const shownAtStart = displayed(server);
          rs.mocked(Alert.alert).mockClear();
          const roll = rnd();
          let kind = "";

          if (roll < 0.06) {
            kind = "unsentCloud";
            const env = EnvironmentId.make("secondary");
            Drafts.clearComposerDraft(KEY);
            const archivedQuestion = nextToken("Q");
            const sharedNote = rnd() < 0.3;
            const archivedNote = nextToken("N");
            const includeArchivedNote = sharedNote || rnd() < 0.7;
            const noteA = includeArchivedNote ? `same note ${archivedNote}` : "";
            const liveQuestion = nextToken("Q");
            const liveNote = sharedNote ? archivedNote : nextToken("N");
            const includeLiveNote = sharedNote ? includeArchivedNote : rnd() < 0.7;
            const noteB = includeLiveNote ? `same note ${liveNote}` : "";
            const questionA = `${pick(MARKERS)} ${archivedQuestion} archived`;
            const questionB = `${pick(MARKERS)} ${liveQuestion} live`;
            Drafts.setComposerDraftText(KEY, noteA ? `${noteA}\n\n${questionA}` : questionA);
            await Drafts.archiveCloudComposerDrafts("acct", new Set([env]), [env]);
            Drafts.setComposerDraftText(KEY, noteB ? `${noteB}\n\n${questionB}` : questionB);
            if (rnd() < 0.5) {
              if (!noteB && rnd() < 0.6) attachPlainImage();
              server.setNext("fail");
              await realSend(server);
              checkSentQuestions();
              if (rnd() < 0.5) removeReturnedFile();
              changeThreadMode();
            }
            await Drafts.restoreCloudComposerDrafts("acct");
            checkRemovedFiles();
            const protectedTokens = [
              archivedQuestion,
              liveQuestion,
              ...(includeArchivedNote ? [archivedNote] : []),
              ...(!sharedNote && includeLiveNote ? [liveNote] : []),
            ];
            const countText = (token: string, text: string) => text.split(token).length - 1;
            for (const token of protectedTokens) {
              const inText = countText(token, live().text);
              const inEntries = messages()
                .filter((message) => message.status !== "shown")
                .reduce((sum, message) => sum + countText(token, message.draft.text), 0);
              if (inText + inEntries !== 1)
                fail("unsent-typed-text-not-once", {
                  token,
                  text: live().text,
                  entries: messages().map((message) => [message.status, message.draft.text]),
                });
            }
            const unsentMainBefore = state.enqueue.mock.calls.length;
            server.setNext("ok");
            const sent = await realSend(server);
            if (sent.main.length > 0 || state.enqueue.mock.calls.length !== unsentMainBefore)
              for (const token of protectedTokens)
                if (
                  sent.main.some((message) => message.text.includes(token)) ||
                  state.enqueue.mock.calls
                    .slice(unsentMainBefore)
                    .some((call) => (call[0] as { text: string }).text.includes(token))
                )
                  fail("unsent-typed-text-reached-main", {
                    token,
                    main: sent.main.map((message) => message.text),
                  });
            trace.push(
              `unsentCloud archived=${JSON.stringify(
                noteA ? `${noteA}\n\n${questionA}` : questionA,
              )} live=${JSON.stringify(noteB ? `${noteB}\n\n${questionB}` : questionB)} after=${JSON.stringify(
                live().text,
              )}`,
            );
          } else if (roll < 0.14) {
            kind = "newQuestion";
            const token = nextToken("Q");
            const noteToken = rnd() < 0.75 ? nextToken("N") : null;
            const note = noteToken
              ? pick([
                  `note ${noteToken}`,
                  `check src/sidebar.tsx ${noteToken}`,
                  `apps/side-panel ${noteToken}`,
                  `remember /side ${noteToken}`,
                  `line one\nline two ${noteToken}`,
                ])
              : rnd() < 0.2
                ? pick(NOTES)
                : "";
            const body = `${token} ${pick([
              "why",
              "what about src/sidebar.tsx",
              "is /btw ok",
              "multi\nline",
              "😀 עברית",
            ])}`;
            const question = `${pick(MARKERS)} ${body}`;
            const nextText = note ? `${note}\n\n${question}` : question;
            textHistory.push(before.text);
            Drafts.setComposerDraftText(KEY, nextText);
            const attachKind = rnd();
            if (attachKind < 0.3) {
              const id = `qf${fileN++}`;
              const at = !note || rnd() < 0.5 ? live().text.length : note.length;
              uiAttach([file(id)], Math.min(at, live().text.length));
            } else if (attachKind < 0.5) attachPlainImage();
            const beforeSend = live();
            const shownBefore = displayed(server);
            const sideN = server.calls.length;
            const mainN = state.enqueue.mock.calls.length;
            const outcome = pick(["fail", "fail", "lostAck", "ok"] as const);
            if (rnd() < 0.35) {
              server.setNext("hold");
              const n = server.calls.length;
              const pending = realSend(server);
              await server.waitForCall(n + 1);
              const during = pick(["none", "note", "edit"]);
              let mutatedDuring = during !== "none";
              if (during === "note") {
                const typed = nextToken("T");
                const current = live().text;
                Drafts.setComposerDraftText(KEY, current ? `${current} ${typed}` : typed);
              } else if (during === "edit") {
                const current = live().text;
                Drafts.setComposerDraftText(KEY, `${current} more`);
              }
              if (rnd() < 0.25) {
                const id = `d${fileN++}`;
                uiAttach([file(id)], live().text.length);
                mutatedDuring = true;
              }
              server.release(outcome);
              await pending;
              trace.push(
                `newQuestion ${JSON.stringify(nextText)} note=${JSON.stringify(
                  Drafts.getComposerDraftSnapshot(KEY).text,
                )} -> ${outcome}`,
              );
              verifySend(beforeSend, shownBefore, sideN, mainN, outcome, undefined, mutatedDuring);
            } else {
              server.setNext(outcome);
              await realSend(server);
              trace.push(
                `newQuestion ${JSON.stringify(nextText)} -> ${outcome} after=${JSON.stringify(
                  live().text,
                )}`,
              );
              verifySend(beforeSend, shownBefore, sideN, mainN, outcome);
            }
          } else if (roll < 0.3) {
            kind = "send";
            const outcome = pick(["fail", "lostAck", "ok", "ok"] as const);
            server.setNext(outcome);
            await realSend(server);
            trace.push(
              `send before=${JSON.stringify(before.text)} outcome=${outcome} after=${JSON.stringify(
                live().text,
              )}`,
            );
            verifySend(before, shownAtStart, sideBefore, mainBefore, outcome);
          } else if (roll < 0.37 && splitBefore) {
            kind = "noteEdit";
            const token = nextToken("M");
            const note = splitBefore.note ? `${splitBefore.note} ${token}` : `edited note ${token}`;
            const next = `${note}\n\n${splitBefore.question}`;
            textHistory.push(before.text);
            Drafts.setComposerDraftText(KEY, next);
            trace.push(`noteEdit -> ${JSON.stringify(next)}`);
            const shown = before.sentSideMessages?.find((entry) => entry.status === "shown");
            if (shown) {
              const kept = messages().find((entry) => entry.messageId === shown.messageId);
              if (!kept || kept.status !== "shown")
                fail("note-only-edit-lost-ids", {
                  before: before.text,
                  next,
                  messages: messages().map((entry) => [entry.messageId, entry.status]),
                });
            }
          } else if (roll < 0.52) {
            kind = "edit";
            const text = live().text;
            const editRoll = rnd();
            let next: string;
            if (editRoll < 0.1) {
              next = pick([
                text,
                text.toUpperCase(),
                "hello /side world",
                "plain note",
                "/side brand new",
                "",
                `${NOTE}\n\nsecret question`,
                `${NOTE}\n\n/sidesecret question`,
              ]);
            } else {
              const start = int(text.length + 1);
              const end = Math.min(text.length, start + (rnd() < 0.5 ? 0 : int(6)));
              const insert = rnd() < 0.3 ? "" : pick(INSERTS);
              next = text.slice(0, start) + insert + text.slice(end);
            }
            textHistory.push(live().text);
            Drafts.setComposerDraftText(KEY, next);
            // Any edit makes a new question, even a space that the sent prompt does not show.
            const editedQuestion = splitSideQuestion(next)?.question;
            if (editedQuestion && editedQuestion !== splitSideQuestion(text)?.question) {
              const editedPrompt = parseSideChatCommand(editedQuestion)?.prompt ?? "";
              cloudQuestionPrompts.delete(editedPrompt);
              undoRestoredPrompts.add(editedPrompt);
            }
            trace.push(`edit -> ${JSON.stringify(next)}`);
          } else if (roll < 0.59) {
            kind = "paste";
            const token = nextToken("P");
            const pasted = pick([
              `${NOTE}\n\n/side ${token} pasted question`,
              `${NOTE} see /side ${token} docs`,
              `/btw ${token} pasted`,
              `plain text ${token}`,
              `${NOTE}\n\n${token} secret question`,
              `${NOTE}\n\napps/side ${token} question`,
              `${NOTE}\n\n${MARKERS[0]} ${token} question`,
            ]);
            textHistory.push(live().text);
            Drafts.setComposerDraftText(KEY, pasted);
            trace.push(`paste -> ${JSON.stringify(pasted)}`);
          } else if (roll < 0.65 && textHistory.length) {
            kind = "undo";
            const previous = textHistory[Math.max(0, textHistory.length - 1 - int(3))]!;
            Drafts.setComposerDraftText(KEY, previous);
            // Undo can bring back a question that was already finished: that is a new question.
            for (const token of questionTokens(previous))
              if (!questionTokens(before.text).includes(token)) questionModes.delete(token);
            const restoredQuestion = splitSideQuestion(previous)?.question;
            const restoredPrompt = restoredQuestion
              ? (parseSideChatCommand(restoredQuestion)?.prompt ?? "")
              : "";
            if (restoredPrompt) {
              cloudQuestionPrompts.delete(restoredPrompt);
              undoRestoredPrompts.add(restoredPrompt);
            }
            trace.push(`undo -> ${JSON.stringify(previous)}`);
          } else if (roll < 0.74) {
            kind = "pick";
            const pickSettings = {
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: pick(["gpt-5.4", "gpt-5.5"]),
              },
              interactionMode: pick(["default", "plan"] as const),
              runtimeMode: pick(["approval-required", "full-access"] as const),
            };
            const questionLine = splitSideQuestion(live().text) !== null;
            const shownEntry = messages().find((message) => message.status === "shown");
            const savedBefore = shownEntry
              ? {
                  modelSelection: shownEntry.draft.modelSelection,
                  interactionMode: shownEntry.draft.interactionMode,
                  runtimeMode: shownEntry.draft.runtimeMode,
                }
              : undefined;
            Drafts.updateComposerDraftSettings(KEY, pickSettings);
            for (const token of screenQuestionTokens())
              questionModes.set(token, pickSettings.runtimeMode);
            trace.push(
              `pick ${JSON.stringify(pickSettings)} before=${JSON.stringify(
                before.text,
              )} after=${JSON.stringify(live().text)}`,
            );
            if (shownEntry) {
              const afterEntry = messages().find(
                (message) => message.messageId === shownEntry.messageId,
              );
              if (questionLine) {
                if (!afterEntry || !sameSettings(afterEntry.draft, pickSettings))
                  fail("question-pick-not-on-entry", {
                    before: before.text,
                    pickSettings,
                    entry: afterEntry?.draft,
                  });
              } else if (!afterEntry || !sameSettings(afterEntry.draft, savedBefore ?? {}))
                fail("draft-pick-changed-saved-entry", {
                  before: before.text,
                  savedBefore,
                  pickSettings,
                  entry: afterEntry?.draft,
                });
            }
          } else if (roll < 0.82) {
            kind = "threadChange";
            state.thread.runtimeMode = pick(["approval-required", "full-access"] as const);
            state.thread.interactionMode = pick(["default", "plan"] as const);
            state.thread.modelSelection = {
              instanceId: "codex",
              model: pick(["gpt-5.4", "gpt-5.5"]),
            };
            trace.push(
              `threadChange ${state.thread.runtimeMode}/${state.thread.interactionMode}/${state.thread.modelSelection.model}`,
            );
          } else if (roll < 0.88 && live().attachments.length < 6) {
            kind = "attach";
            const id = `f${fileN++}`;
            const text = live().text;
            const references = collectComposerContextReferences(text);
            const positions = [0, text.length];
            let offset = 0;
            for (const line of text.split("\n")) {
              positions.push(offset, offset + line.length);
              offset += line.length + 1;
            }
            const safePositions = positions.filter(
              (position) => !references.some((ref) => position > ref.start && position < ref.end),
            );
            const caret = pick(safePositions);
            uiAttach([file(id)], caret);
            trace.push(`attach ${id} at ${caret} -> ${JSON.stringify(live().text)}`);
          } else if (roll < 0.89) {
            kind = "removeFile";
            removeReturnedFile();
          } else if (roll < 0.9) {
            kind = "reload";
            const textBefore = live().text;
            await reloadDrafts();
            if (live().text !== textBefore)
              fail("reload-changed-text", { textBefore, after: live().text });
            trace.push(`reload -> ${JSON.stringify(live().text)}`);
          } else if (roll < 0.93 && messages().length > 0) {
            kind = "lateArrival";
            const entry =
              messages().find((message) => message.status === "shown") ?? messages()[0]!;
            const arrived = server.ran.has(entry.messageId) ? true : pick([false, null] as const);
            Drafts.settleSentSideMessage(KEY, entry.messageId, arrived);
            trace.push(
              `lateArrival ${entry.messageId} arrived=${arrived} after=${JSON.stringify(live().text)}`,
            );
            if (!messages().some((message) => message.messageId === entry.messageId))
              trace.push("lateArrival removed entry");
          } else if (roll < 0.98) {
            kind = "cloud";
            const env = EnvironmentId.make("secondary");
            const archivedBefore = live();
            const archivedSplit = splitSideQuestion(archivedBefore.text);
            const archivedTokens = questionTokens(archivedSplit?.question ?? "");
            const archivedPrompt = archivedSplit
              ? (parseSideChatCommand(archivedSplit.question)?.prompt ?? "")
              : "";
            if (archivedPrompt && !undoRestoredPrompts.has(archivedPrompt))
              cloudQuestionPrompts.add(archivedPrompt);
            if (
              archivedBefore.text.length > 0 ||
              (archivedBefore.sentSideMessages?.length ?? 0) > 0
            )
              await Drafts.archiveCloudComposerDrafts("acct", new Set([env]), [env]);
            let livePrompt = "";
            let createdLive = false;
            if (rnd() < 0.55) {
              createdLive = true;
              const token = nextToken("Q");
              const noteToken = rnd() < 0.7 ? nextToken("N") : null;
              const note = noteToken
                ? pick([`live note ${noteToken}`, `remember /side ${noteToken}`])
                : "";
              const question = `${pick(MARKERS)} ${token} live`;
              const nextText = note ? `${note}\n\n${question}` : question;
              textHistory.push(live().text);
              Drafts.setComposerDraftText(KEY, nextText);
              if (rnd() < 0.3) attachPlainImage();
              const beforeSend = live();
              const shownBeforeCloud = displayed(server);
              const sideN = server.calls.length;
              const mainN = state.enqueue.mock.calls.length;
              server.setNext("fail");
              await realSend(server);
              livePrompt =
                parseSideChatCommand(splitSideQuestion(nextText)?.question ?? "")?.prompt ?? "";
              if (livePrompt && !undoRestoredPrompts.has(livePrompt))
                cloudQuestionPrompts.add(livePrompt);
              verifySend(beforeSend, shownBeforeCloud, sideN, mainN, "fail");
              checkSentQuestions();
              if (rnd() < 0.3) removeReturnedFile();
            }
            if (rnd() < 0.3) changeThreadMode();
            await Drafts.restoreCloudComposerDrafts("acct");
            const shownEntries = messages().filter((entry) => entry.status === "shown");
            if (shownEntries.length > 1)
              fail(
                "cloud-multiple-shown-entries",
                shownEntries.map((e) => e.messageId),
              );
            const screenTokens = screenQuestionTokens();
            if (new Set(screenTokens).size !== screenTokens.length)
              fail("cloud-doubled-question-text", { text: live().text });
            if (createdLive && archivedTokens.length > 0)
              for (const token of archivedTokens) {
                const countToken = (text: string) =>
                  questionTokens(text).filter((found) => found === token).length;
                const inText = countToken(live().text);
                const inEntries = messages()
                  .filter((message) => message.status !== "shown")
                  .reduce((sum, message) => sum + countToken(message.draft.text), 0);
                if (inText + inEntries !== 1)
                  fail("cloud-archived-question-not-once", {
                    token,
                    text: live().text,
                    entries: messages().map((message) => [message.status, message.draft.text]),
                  });
              }
            trace.push(
              `cloud archived=${JSON.stringify(archivedBefore.text)} live=${createdLive} after=${JSON.stringify(
                live().text,
              )}`,
            );
          } else {
            kind = "approval";
            const outcome = pick(["fail", "ok", "lostAck"] as const);
            const beforeDispatch = rs.fn(async () => true);
            server.setNext(outcome);
            await realSend(server, beforeDispatch);
            trace.push(
              `approval before=${JSON.stringify(before.text)} outcome=${outcome} calls=${
                beforeDispatch.mock.calls.length
              } after=${JSON.stringify(live().text)}`,
            );
            verifySend(before, shownAtStart, sideBefore, mainBefore, outcome, beforeDispatch);
          }

          if (
            kind !== "edit" &&
            kind !== "paste" &&
            kind !== "undo" &&
            kind !== "newQuestion" &&
            kind !== "unsentCloud"
          ) {
            for (const token of texts)
              if (!visible(token)) fail("lost-token", { token, kind, text: live().text });
            for (const id of filesBefore)
              if (!removedFiles.has(id) && !fileAccounted(id))
                fail("lost-file", { id, kind, text: live().text });
          }
          checkSentQuestions();
          checkRemovedFiles();
          // Without a marker or a saved entry, the text is no longer that question.
          if (
            splitSideQuestion(live().text) === null &&
            !hasInlineSideMarker(live().text) &&
            !messages().some((message) => message.status === "shown")
          )
            for (const token of questionTokens(live().text)) questionModes.delete(token);
          const callTexts = new Map<string, string>();
          for (const call of server.calls) {
            const prior = callTexts.get(call.ids.messageId);
            if (prior !== undefined && prior !== call.text)
              fail("edited-question-under-old-id", {
                messageId: call.ids.messageId,
                prior,
                text: call.text,
              });
            callTexts.set(call.ids.messageId, call.text);
          }
          for (const prompt of cloudQuestionPrompts) {
            const runs = [...server.ran.values()].filter((text) => text === prompt).length;
            if (runs > 1)
              fail("cloud-question-ran-twice", {
                prompt,
                runs: [...server.ran.values()].filter((text) => text === prompt),
              });
          }
        }
      } finally {
        await Drafts.flushComposerDrafts().catch(() => undefined);
      }
    }
  });
});
