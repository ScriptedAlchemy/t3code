import { createContext, useContext, type ReactNode } from "react";

/**
 * Settings sections and rows drawn where no session exists: the plugin runtime page a native
 * client shows. They draw as on desktop but read no settings, access or scope of their own. The
 * client sends what they show and does what they ask after checking it again, and the page's own
 * view surface places the section's plugin views.
 */
const SessionlessSettingsContext = createContext(false);

export function SessionlessSettings({ children }: { readonly children: ReactNode }) {
  return <SessionlessSettingsContext value>{children}</SessionlessSettingsContext>;
}

export const useSessionlessSettings = () => useContext(SessionlessSettingsContext);
