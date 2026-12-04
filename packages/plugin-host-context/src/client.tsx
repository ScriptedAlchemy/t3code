import { Link, useLocation, useRouter } from "@tanstack/react-router";
import type { UiPlugin } from "@t3tools/plugin-api/ui";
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

export const uiPlugin = {
  ...hostContextIdentity,
  target: "web",
  contributions: [{ localId: "context", kind: "toolbar", Component: HostContextAction }],
} satisfies UiPlugin;
