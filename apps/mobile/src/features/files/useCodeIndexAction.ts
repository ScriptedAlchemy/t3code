import { useAtomValue } from "@effect/atom-react";
import { StackActions } from "@react-navigation/native";
import { codeIndexLabels, supportsCodeIndex } from "@t3tools/client-runtime/projectCode";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";
import { useMessages } from "gt-react-native";
import { use } from "react";
import { Keyboard } from "react-native";

import { rootNavigationRef } from "../../lib/rootNavigation";
import { projectCode } from "../../state/projectCode";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";

const noThread = Atom.make(false);

export function useCodeIndexAction(
  config: ServerConfig | null | undefined,
  thread: Pick<EnvironmentThreadShell, "environmentId" | "projectId" | "id"> | null | undefined,
) {
  const closeInspectorSheet = use(InspectorSheetContext);
  const m = useMessages();
  const allowed = useAtomValue(
    thread ? projectCode.query.permissionAtom(thread.environmentId) : noThread,
  );
  if (!thread || !allowed || !supportsCodeIndex(config)) return null;
  const { environmentId, projectId, id: threadId } = thread;
  return {
    id: "thread-code-index",
    title: m(codeIndexLabels.title),
    icon: "chevron.left.forwardslash.chevron.right",
    onPress: () => {
      Keyboard.dismiss();
      const open = () =>
        rootNavigationRef.dispatch(
          StackActions.push("CodeIndex", { environmentId, projectId, threadId }),
        );
      if (closeInspectorSheet) closeInspectorSheet(open);
      else open();
    },
  };
}
