import { Link, useLocation, useRouter } from "@tanstack/react-router";
import type { UiPlugin, UiViewName, UiViewProps } from "@t3tools/plugin-api/ui";
import { useLocale } from "gt-react";

import { hostContextIdentity } from "./identity.ts";

function HostContextAction() {
  // `useRouter` proves the host instance is reachable; `useLocation` subscribes to its state.
  const router = useRouter();
  const location = useLocation();
  const locale = useLocale();
  return (
    <>
      <Link to="/federated-target">Open federated target</Link>
      <output data-testid="federated-host-context">
        {router === null ? "no router" : location.pathname} · {locale}
      </output>
    </>
  );
}

function ContextView({ surface, scope, Original }: UiViewProps<UiViewName>) {
  return (
    <>
      <Original />
      <output data-testid={`federated-view-${surface}`}>
        {surface} · {scope.environmentId ?? "device"} · {scope.threadId ?? "none"}
      </output>
    </>
  );
}

function FileView({ data, scope, Original }: UiViewProps<"file.preview">) {
  if (data.text.includes("[fixture-view-crash]")) throw new Error("Fixture view failed.");
  return (
    <>
      <output data-testid="federated-view-file.preview">
        {data.path} · {scope.environmentId ?? "device"} · {scope.threadId ?? "none"}
      </output>
      <Original />
    </>
  );
}

export const uiPlugin = {
  ...hostContextIdentity,
  target: "web",
  contributions: [
    { localId: "context", kind: "toolbar", Component: HostContextAction },
    {
      localId: "message",
      kind: "view.decorator",
      surface: "timeline.message",
      Component: ContextView,
    },
    {
      localId: "actions",
      kind: "view.contribution",
      surface: "timeline.actions",
      Component: ContextView,
    },
    {
      localId: "sidebar",
      kind: "view.decorator",
      surface: "sidebar.thread",
      Component: ContextView,
    },
    {
      localId: "details",
      kind: "view.decorator",
      surface: "thread.details",
      Component: ContextView,
    },
    { localId: "file", kind: "view.replacement", surface: "file.preview", Component: FileView },
    {
      localId: "links",
      kind: "view.decorator",
      surface: "thread.linked-items",
      Component: ContextView,
    },
    {
      localId: "settings",
      kind: "view.decorator",
      surface: "settings.section",
      Component: ContextView,
    },
  ],
} satisfies UiPlugin;
