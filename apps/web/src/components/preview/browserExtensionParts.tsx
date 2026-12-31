import type { BrowserActionButtonProps, BrowserActionResult } from "@t3tools/plugin-api/ui";
import { T } from "gt-react";

import { Button } from "~/components/ui/button";

export function PreviewNavigationBlockedMessage() {
  return <T>A browser extension blocked this address</T>;
}

export function ExtensionActionButton(props: BrowserActionButtonProps) {
  return <Button type="button" variant="ghost" size="xs" {...props} />;
}

/** What the host tells the user about the last toolbar action, in plain words. */
export function browserResultMessage(result: BrowserActionResult) {
  switch (result.status) {
    case "dispatched":
      return <T>Sent</T>;
    case "failed":
      return <T>Browser action failed</T>;
    case "refused":
      switch (result.reason) {
        case "not-controlling":
          return <T>Couldn’t take control of this page</T>;
        case "permission-denied":
          return <T>You don't have permission to control this preview</T>;
        case "navigation-policy":
          return <PreviewNavigationBlockedMessage />;
        case "invalid-url":
          return <T>That address can't be opened</T>;
        case "stale-target":
          return <T>This preview changed. Try again</T>;
        case "inactive":
        case "unavailable":
          return <T>Browser action unavailable</T>;
      }
  }
}
