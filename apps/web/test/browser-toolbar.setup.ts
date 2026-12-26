import { beforeEach, rs } from "@rstest/core";

export const nativePreview = {
  navigate: rs.fn(async (_tabId: string, _url: string) => {}),
  refresh: rs.fn(async (_tabId: string) => {}),
  recording: {},
};

// The preview adapter captures the native bridge at module load.
rs.stubGlobal("desktopBridge", { preview: nativePreview });
try {
  await import("../src/components/preview/previewBridge");
} finally {
  rs.unstubAllGlobals();
}

beforeEach(() => {
  nativePreview.navigate.mockClear();
  nativePreview.refresh.mockClear();
});
