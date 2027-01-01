import { createPluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import { createPluginRuntimeHost } from "@t3tools/client-runtime/pluginRuntime/host";
import {
  pluginRuntimeDelivery,
  type FilePreviewMount,
  type PluginRuntimeInbound,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { UiViewCompositionProps } from "@t3tools/plugin-api/ui";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import { describe, expect, it } from "@rstest/core";

import { render } from "../../test/render";
import { getRenderedAppearance, setAppearanceMode } from "../hooks/useTheme";
import { PluginRuntimeSurface } from "./PluginRuntimeSurface";
import { composeRuntimePlugins } from "./runtimeComposition";
import { followRuntimeTheme } from "./runtimeTheme";

const mount: FilePreviewMount = {
  surface: "file.preview",
  view: "file.preview",
  scope: { environmentId: "env", projectId: "p", threadId: "t" },
  data: { path: "src/lib.ts", text: "export const answer = 42;\n", initialLine: null },
  views: [{ contributionId: "example/lens/swap", pluginId: "example/lens", releaseId: "v1" }],
  canQuote: false,
};

/** A native host and a page client joined through the script the native view injects. */
function connect() {
  let client!: ReturnType<typeof createPluginRuntimeClient>;
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () => ({}),
    send: (message: PluginRuntimeInbound) => {
      const script = pluginRuntimeDelivery(message);
      client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
    },
    onState: () => {},
  });
  client = createPluginRuntimeClient((message) => {
    host.receive(JSON.stringify(message));
  });
  return { host, client };
}

describe("plugin runtime page theme", () => {
  it("applies the app's appearance at mount and each live change through web's theme store", () => {
    using _restore = { [Symbol.dispose]: () => void setAppearanceMode("system") };
    const { host, client } = connect();
    let stop = () => {};
    client.onMount((message) => (stop = followRuntimeTheme(client, message.theme)));
    client.post({ _tag: "ready" });
    expect(getRenderedAppearance()).toBe("light");
    host.setTheme("dark");
    expect(getRenderedAppearance()).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    host.setTheme("light");
    expect(getRenderedAppearance()).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    stop();
  });
});

describe("plugin runtime page composition", () => {
  function Swap({ data }: UiViewCompositionProps<"file.preview">) {
    return <section aria-label="Lens swap">Lens swap {data.path}</section>;
  }
  const declaration = {
    kind: "view.replacement",
    surface: "file.preview",
    localId: "swap",
    order: 0,
  } as const;
  const release = {
    format: 1,
    pluginId: "example/lens",
    releaseId: "v1",
    ...uiHostCompatibility,
    effectVersion: featureHostCompatibility.effectVersion,
    contributions: [declaration],
    artifacts: {
      web: {
        entry: `/federation/installed/${"c".repeat(64)}/web/mf-manifest.json`,
        expose: "./ui",
      },
    },
  } as const;
  const installed = { format: 1, plugins: [{ enabled: true, release }] };
  const loadRemote = async (entry: unknown) => ({
    uiPlugin: {
      ...(entry as object),
      target: "web",
      contributions: [{ ...declaration, Component: Swap }],
    },
  });

  /** The runtime page over the registry composed from `uiSelection`, as main.tsx composes it. */
  async function page(uiSelection: string | undefined) {
    const registry = await composeRuntimePlugins(installed, uiSelection, loadRemote as never);
    const posted: string[] = [];
    const client = createPluginRuntimeClient((message) => {
      posted.push(message._tag === "failed" ? `failed:${message.reason}` : message._tag);
    });
    const screen = await render(
      <PluginRuntimeSurface bridge={client} mount={mount} registry={registry} locale="en" />,
    );
    return { screen, posted, registry };
  }

  it("selects the replacement the web build's UI selection names, and draws it", async () => {
    const { screen, posted, registry } = await page(
      JSON.stringify({
        format: 1,
        plugins: [],
        selectedViews: { "file.preview": "example/lens/swap" },
      }),
    );
    await using _screen = screen;
    expect(registry.getSnapshot().views.map(({ id, selected }) => [id, selected])).toEqual([
      ["example/lens/swap", true],
    ]);
    await expect
      .element(screen.getByRole("region", { name: "Lens swap" }))
      .toContainText("Lens swap src/lib.ts");
    expect(posted).toEqual(["mounted"]);
  });

  it("leaves the replacement unselected without a UI selection, so the native viewer stays", async () => {
    const { screen, posted, registry } = await page(undefined);
    await using _screen = screen;
    expect(registry.getSnapshot().views.map(({ selected }) => selected)).toEqual([false]);
    await expect.poll(() => posted).toEqual(["failed:unavailable"]);
    await expect.element(screen.getByText("Lens swap")).not.toBeAttached();
  });
});
