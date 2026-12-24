import { beforeEach, describe, expect, it, rs } from "@rstest/core";
import { PROJECT_FAVICON_MAX_DATA_URL_LENGTH } from "@t3tools/client-runtime/project-favicon-cache";

const native = rs.hoisted(() => ({
  load: rs.fn(async (_url: string, options: { maxWidth: number; maxHeight: number }) => ({
    width: options.maxWidth,
    height: options.maxHeight,
    release: rs.fn(),
  })),
  write: rs.fn(async () => {}),
  path: rs.fn(async () => "/cache/thumbnail"),
  read: rs.fn(),
  remove: rs.fn(),
}));
rs.mock("expo-image", () => ({
  Image: {
    loadAsync: native.load,
    writeToCacheAsync: native.write,
    getCachePathAsync: native.path,
  },
}));
rs.mock("expo-file-system", () => ({
  File: class {
    size = 24_000;
    base64 = native.read;
    delete = native.remove;
  },
}));

import { downscaleProjectFavicon } from "./projectFaviconDatabaseCache";

const png = "iVBORw0KGgoAAAAA";
const image = { url: "https://remote/icon.png" };

beforeEach(() => {
  rs.clearAllMocks();
  native.read.mockReset().mockResolvedValue(png);
  native.load.mockReset().mockImplementation(async (_url, { maxWidth }) => ({
    width: maxWidth,
    height: maxWidth,
    release: rs.fn(),
  }));
});

describe("mobile project icon thumbnails", () => {
  it("reduces an oversized encoding and deletes temporary thumbnail files", async () => {
    native.read.mockResolvedValueOnce(
      `iVBORw0KGgo${"a".repeat(PROJECT_FAVICON_MAX_DATA_URL_LENGTH)}`,
    );
    const thumbnail = await downscaleProjectFavicon(image, new AbortController().signal);
    expect(thumbnail).toBe(`data:image/png;base64,${png}`);
    expect(native.load.mock.calls.map(([, options]) => options.maxWidth)).toEqual([96, 48]);
    expect(native.remove).toHaveBeenCalledTimes(2);
    for (const call of native.load.mock.results)
      expect((await call.value).release).toHaveBeenCalledOnce();
  });
});
