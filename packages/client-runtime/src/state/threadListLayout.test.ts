import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { mSource, type M } from "gt-i18n";
import { afterEach, describe, expect, it, rs } from "@rstest/core";

import { editedThreadGroup, groupDraft, threadGroupEdits } from "../threadGroupEditor.ts";
import { previewThreads } from "../threadRowPreviewThreads.ts";
import { threadGroupEditTargets } from "./threadGroups.ts";
import { sortActiveThreadsByOrderKey } from "./threadSort.ts";
// Import through the same entry as the apps so threadList.ts initializes before threadListLayout.ts.
import {
  buildThreadListItems,
  buildThreadListRowItems,
  changeThreadSwipe,
  DEFAULT_THREAD_SWIPES,
  getThreadListOrderedSection,
  partitionThreadList,
  resolveThreadGroupHeadingAction,
  resolveThreadSwipeButtons,
  threadGroupHeadingsEqual,
  threadListRowsAreEqual,
  threadTitleActions,
  type ThreadListCollection,
  type ThreadListItem,
} from "./threadList.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const [pinned, active, working, settledOpen, settledOther] = previewThreads({
  environmentId: EnvironmentId.make("environment-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

it("offers the matching pin action in the title menu only for eligible threads", () => {
  const thread = active!;
  expect(threadTitleActions(thread, NOW)?.pin).toBe("pinThread");
  expect(threadTitleActions({ ...thread, pinnedAt: NOW }, NOW)?.pin).toBe("unpinThread");
  expect(threadTitleActions({ ...thread, archivedAt: NOW }, NOW)).toBeNull();
});

it("keeps flat project-folder rows in send order when threads share a hidden group", () => {
  const group = { id: "group-a", name: "Alpha" };
  const at = (minute: number) => `2026-06-01T00:0${minute}:00.000Z`;
  const thread = (id: string, sentAt: string, inGroup: boolean) => ({
    ...active!,
    id: ThreadId.make(id),
    createdAt: at(0),
    latestUserAuthoredMessageAt: sentAt,
    group: inGroup ? group : null,
  });
  const { activeThreads } = partitionThreadList({
    threads: [
      thread("older-grouped", at(1), true),
      thread("latest", at(3), false),
      thread("middle-grouped", at(2), true),
    ],
    now: NOW,
    sortActiveBySend: true,
    isWorking: () => false,
  });
  expect(activeThreads.map((row) => row.id)).toEqual(["latest", "middle-grouped", "older-grouped"]);
});

it("swaps Snooze into full swipe without promoting the second button when snooze is gated", () => {
  const swipes = changeThreadSwipe(DEFAULT_THREAD_SWIPES, "full", "snooze");
  expect(swipes).toEqual({ full: "snooze", secondary: "settle" });
  const defaults = { primary: "settle", secondary: "snooze" } as const;
  expect(resolveThreadSwipeButtons(defaults, swipes, active!, true, true)).toEqual({
    primary: "snooze",
    secondary: "settle",
  });
  const copy = changeThreadSwipe(swipes, "secondary", "copy-thread");
  const gated = { primary: "settle", secondary: null } as const;
  expect(resolveThreadSwipeButtons(gated, copy, active!, true, true)).toEqual({
    primary: null,
    secondary: "copy-thread",
  });
  expect(resolveThreadSwipeButtons(gated, copy, active!, false, true)).toEqual({
    primary: null,
    secondary: null,
  });
  const wake = { primary: "unsnooze", secondary: null } as const;
  expect(resolveThreadSwipeButtons(wake, swipes, active!, true, true)).toEqual(wake);
});

describe("buildThreadListItems", () => {
  it("hides and orders rows as sidebar collection policies ask, keeping the open thread's row", () => {
    const at = (minute: number) => `2026-06-01T00:0${minute}:00.000Z`;
    const row = (id: string, minute: number, settled = false) => ({
      ...active!,
      id: ThreadId.make(id),
      createdAt: at(0),
      latestUserAuthoredMessageAt: at(minute),
      settledOverride: settled ? ("settled" as const) : null,
    });
    const key = (id: string) => `${active!.environmentId}:${id}`;
    const threads = [row("a", 1), row("b", 2), row("c", 3), row("d", 4)];
    const base = { threads, environmentId: null, searchQuery: "", now: NOW };
    const ids = (layout: ReturnType<typeof buildThreadListItems>) =>
      layout.items.map((item) => String(item.thread.id));
    const hostOrder = ids(buildThreadListItems(base));
    const collection = { hiddenKeys: new Set([key("b"), key("d")]), orderedKeys: [key("a")] };

    // Hidden rows leave; the ordered row leads and the rest keep the host's order after it.
    expect(ids(buildThreadListItems({ ...base, collection }))).toEqual([
      "a",
      ...hostOrder.filter((id) => id === "c"),
    ]);
    // The open thread stays listed even when a late answer hides it.
    expect(ids(buildThreadListItems({ ...base, collection, selectedThreadKey: key("d") }))).toEqual(
      ["a", ...hostOrder.filter((id) => id === "c" || id === "d")],
    );
    // No answer leaves the host's list as it is.
    expect(ids(buildThreadListItems({ ...base, collection: null }))).toEqual(hostOrder);

    // A policy orders settled rows before the shelf pages them, as the web sidebar does.
    const settled = [row("s1", 1, true), row("s2", 2, true), row("s3", 3, true)];
    const slim = (layout: ReturnType<typeof buildThreadListItems>) =>
      layout.items.filter((item) => item.variant === "slim").map((item) => String(item.thread.id));
    const [hostFirst] = slim(buildThreadListItems({ ...base, threads: settled, settledLimit: 1 }));
    const promoted = ["s1", "s2", "s3"].find((id) => id !== hostFirst)!;
    const paged = buildThreadListItems({
      ...base,
      threads: settled,
      settledLimit: 1,
      collection: { hiddenKeys: new Set(), orderedKeys: [key(promoted)] },
    });
    expect(slim(paged)).toEqual([promoted]);
  });

  it("lets each environment order only its own rows, in their places, keeping groups together", () => {
    const row = (environment: string, id: string, minute: number, group?: string) => ({
      ...active!,
      environmentId: EnvironmentId.make(environment),
      id: ThreadId.make(id),
      createdAt: "2026-06-01T00:00:00.000Z",
      latestUserAuthoredMessageAt: `2026-06-01T00:0${minute}:00.000Z`,
      settledOverride: "settled" as const,
      ...(group === undefined ? {} : { group: { id: group, name: group } }),
    });
    const threads = [row("a", "a1", 1), row("b", "b1", 2), row("a", "a2", 3), row("b", "b2", 4)];
    const base = { threads, environmentId: null, searchQuery: "", now: NOW };
    const slim = (layout: ReturnType<typeof buildThreadListItems>) =>
      layout.items.filter((item) => item.variant === "slim").map((item) => String(item.thread.id));
    const hostOrder = slim(buildThreadListItems(base));
    const envOf = (id: string) => id[0]!;
    const hostLast = (environment: string) =>
      hostOrder.findLast((id) => envOf(id) === environment)!;
    // Environment a ranks its later row first; environment b ranks nothing.
    const ordered = slim(
      buildThreadListItems({
        ...base,
        collection: { hiddenKeys: new Set(), orderedKeys: [`a:${hostLast("a")}`] },
      }),
    );
    // b's rows keep their places and a's rows swap within the places a's rows held.
    expect(ordered.map(envOf)).toEqual(hostOrder.map(envOf));
    expect(ordered.filter((id) => envOf(id) === "b")).toEqual(
      hostOrder.filter((id) => envOf(id) === "b"),
    );
    expect(ordered.find((id) => envOf(id) === "a")).toBe(hostLast("a"));
    // Both environments order: each permutes only its own places.
    const both = slim(
      buildThreadListItems({
        ...base,
        collection: {
          hiddenKeys: new Set(),
          orderedKeys: [`a:${hostLast("a")}`, `b:${hostLast("b")}`],
        },
      }),
    );
    expect(both.map(envOf)).toEqual(hostOrder.map(envOf));
    expect(both.find((id) => envOf(id) === "b")).toBe(hostLast("b"));

    // A policy that ranks an unrelated row between a group's members does not split the group.
    const snoozed = (id: string, minute: number, group?: string) => ({
      ...row("a", id, minute, group),
      settledOverride: null,
      snoozedUntil: "2099-01-01T00:00:00.000Z",
    });
    const listed = buildThreadListItems({
      ...base,
      threads: [snoozed("g1", 1, "g"), snoozed("x", 2), snoozed("g2", 3, "g")],
      snoozedShelfExpanded: true,
      collection: { hiddenKeys: new Set(), orderedKeys: ["a:g1", "a:x", "a:g2"] },
    }).items.map((item) => String(item.thread.id));
    expect(listed).toEqual(["g1", "g2", "x"]);
  });

  it("uses the environments' own uncertainty for the settled count when it is given", () => {
    const settled = [
      {
        ...active!,
        id: ThreadId.make("s1"),
        createdAt: "2026-06-01T00:00:00.000Z",
        latestUserAuthoredMessageAt: "2026-06-01T00:01:00.000Z",
        settledOverride: "settled" as const,
      },
    ];
    const known = (collection: ThreadListCollection) =>
      buildThreadListItems({
        threads: settled,
        environmentId: null,
        searchQuery: "",
        now: NOW,
        unloadedSettledCount: 3,
        collection,
      }).settledCountKnown;
    const filtering = { hiddenKeys: new Set<string>(), orderedKeys: [], filtersVisibility: true };
    // A filtering environment that is fully loaded beside one with history and no filter is exact.
    expect(known({ ...filtering, uncertainSettledCount: false })).toBe(true);
    expect(known({ ...filtering, uncertainSettledCount: true })).toBe(false);
    expect(known(filtering)).toBe(false);
  });

  it("leaves the settled count uncertain while a plugin filter has not seen older history", () => {
    const settled = ["s1", "s2"].map((id, index) => ({
      ...active!,
      id: ThreadId.make(id),
      createdAt: "2026-06-01T00:00:00.000Z",
      latestUserAuthoredMessageAt: `2026-06-01T00:0${index + 1}:00.000Z`,
      settledOverride: "settled" as const,
    }));
    const layoutOf = (collection: ThreadListCollection | null, unloadedSettledCount: number) =>
      buildThreadListItems({
        threads: settled,
        environmentId: null,
        searchQuery: "",
        now: NOW,
        unloadedSettledCount,
        collection,
      });
    const filtering = { hiddenKeys: new Set<string>(), orderedKeys: [], filtersVisibility: true };
    // As on the web sidebar: a filter that has not seen unloaded threads makes a total unreliable.
    const uncertain = layoutOf(filtering, 3);
    expect(uncertain.settledCountKnown).toBe(false);
    expect(layoutOf(filtering, 0).settledCountKnown).toBe(true);
    expect(layoutOf({ ...filtering, filtersVisibility: false }, 3).settledCountKnown).toBe(true);
    expect(layoutOf(null, 3).settledCountKnown).toBe(true);
    // Hiding a loaded row keeps the answer, since the list rebuilds without it.
    expect(
      layoutOf({ ...filtering, hiddenKeys: new Set([`${active!.environmentId}:s1`]) }, 3)
        .settledCountKnown,
    ).toBe(false);

    const shelf = (layout: ReturnType<typeof buildThreadListItems>) =>
      buildThreadListRowItems({
        ...layout,
        pendingTasks: [],
        settledShelfExpanded: true,
        settledCountKnown: layout.settledCountKnown,
      }).find((row) => row.type === "list-settled-shelf");
    expect(shelf(uncertain)).toMatchObject({ countKnown: false });
    expect(shelf(layoutOf(null, 3))).toMatchObject({ countKnown: true });
  });

  it("starts each shelf where its rows begin and keeps the open thread under a collapsed one", () => {
    const threads = [
      { ...settledOther!, settledOverride: "settled" as const },
      working!,
      active!,
      { ...settledOpen!, settledOverride: "settled" as const },
      { ...pinned!, pinnedAt: "2026-06-01T00:00:00.000Z" },
    ];
    const layout = buildThreadListItems({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      workingShelfExpanded: true,
      settledShelfExpanded: false,
      selectedThreadKey: `${settledOpen!.environmentId}:${settledOpen!.id}`,
    });

    expect(layout.items.map((item) => [item.thread.id, item.variant, item.pinned])).toEqual([
      [pinned!.id, "card", true],
      [active!.id, "card", false],
      [working!.id, "card", false],
      [settledOpen!.id, "slim", false],
    ]);
    expect(layout).toMatchObject({
      workingCount: 1,
      workingShelfHeaderIndex: 2,
      snoozedShelfHeaderIndex: null,
      settledCount: 2,
      settledShelfHeaderIndex: 3,
    });

    const rows = buildThreadListRowItems({
      ...layout,
      pendingTasks: [],
      workingShelfExpanded: true,
      settledShelfExpanded: false,
    });
    expect(rows.map((row) => (row.type === "list-thread" ? row.item.thread.id : row.type))).toEqual(
      [
        pinned!.id,
        active!.id,
        "list-working-shelf",
        working!.id,
        "list-settled-shelf",
        settledOpen!.id,
      ],
    );
  });

  it("lays out collapsible group headings and shares snooze wake labels", () => {
    const groupA = { id: "group-a", name: "Alpha" };
    const icon = { kind: "lucide", name: "bug", color: "red" } as const;
    const groupB = { id: "group-b", name: "Beta" };
    const wakeAt = "2026-06-03T09:00:00.000Z";
    const threads = [
      {
        ...settledOther!,
        id: ThreadId.make("archived"),
        archivedAt: NOW,
        group: { ...groupA, icon: { ...icon, name: "star" } },
      },
      {
        ...settledOther!,
        id: ThreadId.make("hidden"),
        environmentId: EnvironmentId.make("hidden"),
        group: { ...groupA, icon },
      },
      { ...active!, group: groupA, pullRequests: working!.pullRequests },
      {
        ...working!,
        group: groupA,
        pullRequests: [...working!.pullRequests, ...pinned!.pullRequests],
      },
      { ...pinned!, pinnedAt: null, group: null },
      {
        ...settledOther!,
        id: settledOpen!.id,
        snoozedUntil: wakeAt,
        group: groupB,
      },
      {
        ...settledOther!,
        snoozedUntil: wakeAt,
        group: groupB,
      },
    ];
    const selectedKey = `${settledOpen!.environmentId}:${settledOpen!.id}`;
    const layout = buildThreadListItems({
      threads,
      environmentId: active!.environmentId,
      searchQuery: "",
      now: NOW,
      snoozedShelfExpanded: true,
      selectedThreadKey: selectedKey,
      toggledGroupKeys: new Set([groupA.id]),
    });

    const rows = buildThreadListRowItems({
      ...layout,
      pendingTasks: [],
      snoozedShelfExpanded: true,
      snoozeLabelNow: NOW,
    });

    const heading = layout.groupHeadings![0]!.heading;

    expect(heading.group.icon).toEqual(icon);
    expect(threadGroupEditTargets(threads, groupA.id).map((thread) => thread.id)).toEqual([
      "hidden",
      active!.id,
      working!.id,
    ]);
    const draft = groupDraft(groupA, threads);
    expect(editedThreadGroup({ ...draft, name: "Renamed" })?.icon).toEqual(icon);
    expect(editedThreadGroup({ ...draft, iconName: undefined })).toEqual(groupA);
    const live = { ...groupA, name: "Remote", icon: { ...icon, name: "star" } };
    const members = [{ ...active!, group: live }];
    expect(threadGroupEdits({ ...draft, name: "Local" }, members)[0]?.group).toEqual({
      ...live,
      name: "Local",
    });
    expect(threadGroupEdits({ ...draft, iconName: undefined }, members)[0]?.group).toEqual({
      id: groupA.id,
      name: live.name,
    });
    expect(threadGroupHeadingsEqual(heading, { ...heading, group: groupA })).toBe(false);
    expect(rows[0]).toMatchObject({ heading: { pullRequestCount: 2 } });
    // Active groupA is toggled collapsed (no selected thread -> 0 rows under its heading).
    // Snoozed groupB starts collapsed, keeping only the selected thread with groupEnd/groupActive.
    expect(
      rows.map((row) =>
        row.type === "list-group"
          ? `group:${row.heading.section}:${row.heading.group.id}:${row.heading.collapsed}:${row.sharedWakeLabelText !== undefined}`
          : row.type === "list-thread"
            ? `${row.item.thread.id}:end=${row.item.groupEnd === true}:active=${row.item.groupActive === true}:wake=${row.snoozeWakeLabelText !== undefined}:div=${row.showTrailingDivider}`
            : row.type,
      ),
    ).toEqual([
      "group:active:group-a:true:false",
      `${pinned!.id}:end=false:active=false:wake=false:div=false`,
      "list-snoozed-shelf",
      "group:snoozed:group-b:true:true",
      `${settledOpen!.id}:end=true:active=true:wake=false:div=false`,
    ]);
  });

  it("sorts pinned and active threads once per shell update for move order and layout", () => {
    const at = (minute: number) => `2026-06-01T${String(minute).padStart(2, "0")}:00:00.000Z`;
    // Only the section sorts read order keys here, so key reads count sort passes.
    const keyReads = { pinned: 0, active: 0 };
    const threads = Array.from({ length: 12 }, (_, index) =>
      Object.defineProperties(
        {
          ...active!,
          id: ThreadId.make(`thread-${index}`),
          createdAt: at(index),
          updatedAt: at(index),
          pinnedAt: index < 4 ? at(index) : null,
          settledOverride: index >= 9 ? ("settled" as const) : null,
        },
        {
          pinOrderKey: { get: () => (keyReads.pinned++, null) },
          activeOrderKey: { get: () => (keyReads.active++, null) },
        },
      ),
    );
    const shellUpdate = (input: typeof threads) => {
      keyReads.pinned = 0;
      keyReads.active = 0;
      const order = [
        ...getThreadListOrderedSection({ threads: input, section: "pinned", now: NOW }),
        ...getThreadListOrderedSection({ threads: input, section: "active", now: NOW }),
      ];
      const layout = buildThreadListItems({
        threads: input,
        environmentId: null,
        searchQuery: "",
        now: NOW,
      });
      return { order, layout, reads: { ...keyReads } };
    };
    shellUpdate(threads);
    const updated = threads.map((thread) =>
      thread.id === "thread-6" ? { ...thread, title: "Renamed" } : thread,
    );
    const { order, layout, reads } = shellUpdate(updated);
    keyReads.active = 0;
    sortActiveThreadsByOrderKey(updated.slice(4, 9), undefined, updated);
    expect(
      [reads.pinned, reads.active],
      "order key reads by pinned and active sorts for one shell update",
    ).toEqual([0, keyReads.active]);
    expect(layout.items.slice(0, order.length).map((item) => item.thread)).toEqual(order);
  });
});

it("runs a group heading's Pin and Snooze on the group's current threads", () => {
  const group = { id: "group-a", name: "Alpha" };
  const pinnedAt = "2026-06-01T00:00:00.000Z";
  const threads = [
    { ...pinned!, pinnedAt, group },
    { ...active!, group },
    // Pinned on a machine the list filters out: it would keep the group in Pinned.
    { ...settledOther!, environmentId: EnvironmentId.make("hidden"), pinnedAt, group },
  ];
  const headingIn = (environmentId: EnvironmentId | null, list = threads) =>
    buildThreadListItems({ threads: list, environmentId, searchQuery: "", now: NOW })
      .groupHeadings![0]!.heading;
  const ids = (plan: ReturnType<typeof resolveThreadGroupHeadingAction>) =>
    "threads" in plan ? [plan.kind, plan.threads.map((thread) => thread.id)] : [plan.kind];

  const pinnedHeading = headingIn(active!.environmentId);
  expect(pinnedHeading.section).toBe("pinned");
  expect(
    ids(
      resolveThreadGroupHeadingAction({ heading: pinnedHeading, action: "pin", threads, now: NOW }),
    ),
  ).toEqual(["unpin", [pinned!.id, settledOther!.id]]);

  const unpinned = threads.slice(0, 2).map((thread) => ({ ...thread, pinnedAt: null }));
  const activeHeading = headingIn(null, unpinned);
  expect(
    ids(
      resolveThreadGroupHeadingAction({
        heading: activeHeading,
        action: "pin",
        threads: unpinned,
        now: NOW,
      }),
    ),
  ).toEqual(["pin", activeHeading.threadKeys.map((key) => key.split(":")[1])]);
  // A thread that left the group since the heading rendered is not changed.
  expect(
    ids(
      resolveThreadGroupHeadingAction({
        heading: activeHeading,
        action: "settle",
        threads: [unpinned[0]!, { ...unpinned[1]!, group: null }],
        now: NOW,
      }),
    ),
  ).toEqual(["settle", [unpinned[0]!.id]]);
  // The first snooze has expired, but the second thread moved to Snoozed while the picker was open.
  expect(
    ids(
      resolveThreadGroupHeadingAction({
        heading: activeHeading,
        action: "snooze",
        threads: [
          { ...unpinned[0]!, snoozedUntil: NOW },
          { ...unpinned[1]!, snoozedAt: NOW, snoozedUntil: "2026-06-03T00:00:00.000Z" },
        ],
        now: NOW,
      }),
    ),
  ).toEqual(["snooze", [unpinned[0]!.id]]);
  expect(
    resolveThreadGroupHeadingAction({
      heading: activeHeading,
      action: "snooze",
      threads: [unpinned[0]!, { ...unpinned[1]!, hasPendingApprovals: true }],
      now: NOW,
    }),
  ).toMatchObject({ kind: "cannot-snooze", thread: { id: active!.id } });
  expect(
    resolveThreadGroupHeadingAction({
      heading: activeHeading,
      action: "snooze",
      threads: [unpinned[0]!, { ...unpinned[1]!, pendingGuestMessageCount: 1 }],
      now: NOW,
    }),
  ).toMatchObject({
    kind: "cannot-snooze",
    reason: "A guest sent this thread a message. Review it before snoozing the thread.",
  });
});

describe("buildThreadListRowItems time labels", () => {
  afterEach(() => {
    rs.useRealTimers();
  });

  it("reads the clock and the shell's status on every build", () => {
    rs.useFakeTimers({ now: Date.parse(NOW) });
    const ago = (clock: string) => `2026-06-01T${clock}:00.000Z`;
    const thread = {
      ...settledOther!,
      latestRun: null,
      runtime: null,
      settledAt: ago("22:30"),
      latestUserMessageAt: null,
      updatedAt: ago("23:55"),
    };
    const row = (
      shell: ThreadListItem["thread"],
      extra: Partial<ThreadListItem> = {},
    ): ThreadListItem => ({
      thread: shell,
      variant: "card",
      snoozed: false,
      pinned: false,
      wokeAt: null,
      isLast: false,
      ...extra,
    });
    const labels = (items: ReadonlyArray<ThreadListItem>, resolve: M = mSource) =>
      buildThreadListRowItems({ items, pendingTasks: [], resolve }).map((entry) =>
        entry.type === "list-thread" ? entry.timeLabel : entry.type,
      );

    expect(
      labels([
        row(thread),
        row(thread, { variant: "slim" }),
        row(thread, { variant: "slim", snoozed: true }),
        row(thread, { wokeAt: ago("23:59") }),
        row({ ...thread, updatedAt: "", createdAt: "bad" }),
      ]),
    ).toEqual(["5m", "1h", "5m", "", ""]);

    rs.setSystemTime(Date.parse(NOW) + 60_000);
    expect(labels([row(thread)])).toEqual(["6m"]);
    expect(labels([row(thread)], ((message) => `x${mSource(message)}`) as M)).toEqual(["x6m"]);
    expect(labels([row({ ...thread, hasPendingApprovals: true })])).toEqual([""]);
  });

  const tickRows = (minute: number, threads: ReadonlyArray<ThreadListItem["thread"]>) => {
    const now = `2026-06-02T00:${String(minute).padStart(2, "0")}:00.000Z`;
    rs.setSystemTime(Date.parse(now));
    const items = threads.map((thread): ThreadListItem => ({
      thread,
      variant: thread.settledAt === null ? "card" : "slim",
      snoozed: thread.snoozedUntil != null,
      pinned: false,
      wokeAt: null,
      isLast: false,
    }));
    return buildThreadListRowItems({
      items,
      pendingTasks: [],
      snoozeLabelNow: now,
    });
  };
  const invalidatedRows = (
    before: ReturnType<typeof tickRows>,
    after: ReturnType<typeof tickRows>,
  ) => after.filter((row, index) => !threadListRowsAreEqual(before[index]!, row)).length;

  it("keeps snoozable rows with unchanged labels equal across minute ticks", () => {
    rs.useFakeTimers({ now: Date.parse(NOW) });
    const hoursAgo = (hours: number) =>
      `2026-06-01T${String(24 - hours).padStart(2, "0")}:00:00.000Z`;
    const quiet = { ...settledOther!, latestRun: null, runtime: null, latestUserMessageAt: null };
    const threads = Array.from({ length: 6 }, (_, index) => ({
      ...quiet,
      id: ThreadId.make(`quiet-${index}`),
      updatedAt: hoursAgo(2 + index),
      settledAt: index % 2 === 0 ? null : hoursAgo(3 + index),
    }));
    let previous = tickRows(0, threads);
    let invalidated = 0;
    for (let minute = 1; minute <= 10; minute += 1) {
      const next = tickRows(minute, threads);
      invalidated += invalidatedRows(previous, next);
      previous = next;
    }
    expect(invalidated, "rows invalidated by minute ticks with unchanged labels").toBe(0);
  });

  it("still invalidates rows whose time or wake label changes on a minute tick", () => {
    rs.useFakeTimers({ now: Date.parse(NOW) });
    const quiet = { ...settledOther!, latestRun: null, runtime: null, latestUserMessageAt: null };
    const threads = [
      {
        ...quiet,
        id: ThreadId.make("recent"),
        settledAt: null,
        updatedAt: "2026-06-01T23:55:00.000Z",
      },
      {
        ...quiet,
        id: ThreadId.make("waking"),
        settledAt: null,
        updatedAt: "2026-06-01T20:00:00.000Z",
        snoozedUntil: "2026-06-02T00:05:00.000Z",
      },
    ];
    const before = tickRows(0, threads);
    const after = tickRows(1, threads);
    expect(
      after.map((row) =>
        row.type === "list-thread" ? [row.timeLabel, row.snoozeWakeLabelText] : [],
      ),
    ).toEqual([
      ["6m", undefined],
      ["", "4m"],
    ]);
    expect(
      before.map((row) => (row.type === "list-thread" ? row.snoozeWakeLabelText : "")),
    ).toEqual([undefined, "5m"]);
    expect(invalidatedRows(before, after)).toBe(2);
  });
});
