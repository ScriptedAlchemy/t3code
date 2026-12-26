import { EnvironmentId, GuestShareId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadGuestShare } from "@t3tools/contracts/guestShare";
import * as DateTime from "effect/DateTime";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, rs } from "@rstest/core";

const { Slot, sharing, created } = rs.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => children,
  created: {
    share: undefined as ThreadGuestShare | null | undefined,
    updatedAt: "1970-01-01T00:00:00.000Z",
    command: rs.fn(),
  },
  sharing: { messages: [] as Array<{ status: "pending" | "dismissed" }> },
}));

rs.mock("react-native", () => ({
  Platform: { OS: "ios" },
  ScrollView: Slot,
  View: Slot,
  Share: {},
}));
rs.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ goBack: () => {} }),
  usePreventRemove: () => {},
}));
rs.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
rs.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: { value: unknown }, select?: (value: unknown) => unknown) =>
    select
      ? select(atom.value)
      : atom.value === "thread"
        ? { projection: { thread: { updatedAt: DateTime.makeUnsafe(created.updatedAt) } } }
        : atom.value,
}));
rs.mock("../../state/server", () => ({
  serverEnvironment: { createGuestShare: { permissionAtom: () => ({ value: true }) } },
  environmentServerConfigsAtom: {},
}));
rs.mock("../../state/threads", () => ({
  environmentThreadDetails: {
    threadAtom: () => ({ value: "thread" }),
    statusAtom: () => ({ value: "ready" }),
    errorAtom: () => ({ value: null }),
  },
}));
rs.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => created.command }));
rs.mock("./ThreadGuestShareBar", () => ({
  useThreadGuestShare: () =>
    created.share !== undefined
      ? created.share
      : {
          guestName: null,
          expiresAt: "1970-01-01T00:00:01.000Z",
          messages: sharing.messages,
        },
}));
rs.mock("../../components/ui/AppText", () => ({ AppText: Slot }));
rs.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
rs.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
rs.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
rs.mock("../../components/ui/SheetHeader", () => ({ SheetHeader: () => null }));
rs.mock("../../components/ui/ScreenContent", () => ({ ScreenContent: Slot }));
rs.mock("../../components/ui/Dialog", () => ({}));
rs.mock("../../native/StackHeader", () => ({ NativeStackScreenOptions: () => null }));
rs.mock("../../lib/copyTextWithHaptic", () => ({ tryCopyTextWithHaptic: () => true }));

import { ThreadGuestShareSheet } from "./ThreadGuestShareSheet";

it.each(["expired", "stopped", "redeemed"] as const)(
  "hides a created link after it is %s, while keeping it through projection catch-up",
  async (change) => {
    created.share = undefined;
    created.updatedAt = "1970-01-01T00:00:00.000Z";
    sharing.messages = [];
    const share: ThreadGuestShare = {
      id: GuestShareId.make("created"),
      host: "env.t3.test",
      createdAt: "1970-01-01T00:00:00.100Z",
      expiresAt: "1970-01-01T00:00:01.000Z",
      guestName: null,
      messages: [],
    };
    const url = "https://env.t3.test/guest#invite";
    created.command.mockResolvedValue({ _tag: "Success", value: { url, share } });
    rs.useFakeTimers();
    rs.setSystemTime(0);
    rs.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    const renderSheet = () =>
      root.render(
        <ThreadGuestShareSheet
          route={{
            params: {
              environmentId: EnvironmentId.make("test"),
              threadId: ThreadId.make("thread"),
            },
          }}
        />,
      );
    try {
      await act(renderSheet);
      await act(async () => container.querySelector("button")!.click());
      expect(container.textContent).toContain(url);
      created.share = share;
      created.updatedAt = share.createdAt;
      await act(renderSheet);
      expect(container.textContent).toContain(url);
      expect(container.textContent).toContain("Copy");
      if (change === "expired") {
        await act(() => rs.advanceTimersByTimeAsync(1000));
      } else {
        created.updatedAt = "1970-01-01T00:00:00.200Z";
        created.share =
          change === "redeemed"
            ? { ...share, guestName: "Sam" }
            : { ...share, id: GuestShareId.make("other") };
        if (change === "stopped") created.share = null;
        await act(renderSheet);
      }
      expect(container.textContent).not.toContain(url);
      expect(container.textContent).not.toContain("Copy");
      expect(container.textContent).not.toContain("Share");
    } finally {
      act(() => root.unmount());
      rs.useRealTimers();
      rs.unstubAllGlobals();
      created.command.mockReset();
      created.share = undefined;
    }
  },
);
