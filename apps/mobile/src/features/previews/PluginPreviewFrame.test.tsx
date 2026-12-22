import { act, type CSSProperties } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { PluginPreviewFrame } from "./PluginPreviewFrame";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- The Expo view needs a native runtime. Exercise the actual frame component and apply only the props that the native image consumes.
vi.mock("expo-image", () => ({
  Image: (props: {
    accessible?: boolean;
    accessibilityRole?: "image";
    accessibilityLabel?: string;
    style?: CSSProperties;
    contentFit?: "contain";
    source: { uri: string };
  }) => (
    <img
      aria-hidden={!props.accessible}
      role={props.accessibilityRole === "image" ? "img" : undefined}
      alt={props.accessibilityLabel}
      src={props.source.uri}
      style={{ ...props.style, objectFit: props.contentFit }}
    />
  ),
}));

it("fills the native preview with the labeled observation image", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const image =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNwcHD4DwADRAHA6ce2AgAAAABJRU5ErkJggg==";
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    act(() =>
      root.render(
        <PluginPreviewFrame uri={image} mediaId="frame" title="Fixture window" onError={vi.fn()} />,
      ),
    );
    const rendered = container.querySelector("img");
    expect(rendered).not.toBeNull();
    expect(rendered?.style.width).toBe("100%");
    expect(rendered?.style.height).toBe("100%");
    expect(rendered?.style.objectFit).toBe("contain");
    expect(rendered?.getAttribute("aria-hidden")).toBe("false");
    expect(rendered?.getAttribute("role")).toBe("img");
    expect(rendered?.alt).toBe("Fixture window");
    expect(rendered?.getAttribute("src")).toBe(image);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
