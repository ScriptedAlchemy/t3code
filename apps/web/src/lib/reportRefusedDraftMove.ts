import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import type { MessageResolver } from "../i18n/messages";

/** Says why `canMoveDraftToProject` refused, and what lets the move through. */
export function reportRefusedDraftMove(title: string, resolve: MessageResolver) {
  toastManager.add({
    ...stackedThreadToast({
      type: "error",
      title,
      description: resolve(
        msg(
          "An unsent draft has plugin context that can't move. Remove that context, then try again.",
        ),
      ),
    }),
    id: "draft-move-refused",
  });
}
