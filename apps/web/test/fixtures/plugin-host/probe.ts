import type {
  PluginActions,
  PluginPageScope,
  PluginProjectNavigation,
  WorkspacePanelProps,
} from "@t3tools/plugin-api/ui";

/** What one component last read from the host, by `<plugin>:<component>`. */
export interface HostReading {
  readonly scope: PluginPageScope;
  readonly navigation: PluginProjectNavigation | undefined;
  readonly actions: PluginActions | undefined;
  readonly presentation: object | undefined;
}

declare global {
  var hostReadings: Map<string, HostReading> | undefined;
  /** The props a panel last received, for host rules the hooks do not expose. */
  var hostPanel: WorkspacePanelProps | undefined;
}

export function record(name: string, reading: HostReading) {
  (globalThis.hostReadings ??= new Map()).set(name, reading);
}

export function recordPanel(props: WorkspacePanelProps) {
  globalThis.hostPanel = props;
}
