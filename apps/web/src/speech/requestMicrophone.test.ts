import { expect, it, rs } from "@rstest/core";
import { requestMicrophone } from "./requestMicrophone";

function setup(input: {
  readonly getUserMedia: ReturnType<typeof rs.fn>;
  readonly platform?: string;
  readonly restartAudioService?: () => Promise<boolean>;
}) {
  const navigator = rs.spyOn(globalThis, "navigator", "get").mockReturnValue({
    mediaDevices: { getUserMedia: input.getUserMedia },
  } as unknown as Navigator);
  rs.stubGlobal("window", {
    desktopBridge: {
      getClientPlatform: () => input.platform ?? "linux",
      ...(input.restartAudioService ? { restartAudioService: input.restartAudioService } : {}),
    },
  });
  return {
    [Symbol.dispose]() {
      navigator.mockRestore();
      rs.unstubAllGlobals();
    },
  };
}

it.each(["NotFoundError"])("reopens the Linux desktop microphone once after %s", async (name) => {
  const stream = {} as MediaStream;
  const getUserMedia = rs
    .fn()
    .mockRejectedValueOnce(new DOMException("Disconnected", name))
    .mockResolvedValue(stream);
  const restartAudioService = rs.fn().mockResolvedValue(true);
  using _env = setup({ getUserMedia, restartAudioService });
  expect(await requestMicrophone("")).toBe(stream);
  expect(getUserMedia.mock.calls).toEqual([[{ audio: true }], [{ audio: true }]]);
  expect(restartAudioService).toHaveBeenCalledOnce();
});
