import { vi } from "vite-plus/test";

const nativePreview = {
  navigate: vi.fn(async (_tabId: string, _url: string) => {}),
  refresh: vi.fn(async (_tabId: string) => {}),
  recording: {},
};

// The preview adapter captures the native bridge at module load.
vi.stubGlobal("desktopBridge", { preview: nativePreview });
try {
  await import("../src/components/preview/previewBridge");
} finally {
  vi.unstubAllGlobals();
}
