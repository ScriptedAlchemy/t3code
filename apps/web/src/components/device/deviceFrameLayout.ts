import type { DeviceScreenSize } from "@t3tools/client-runtime/device/stream";
import type { DevicePlatform } from "@t3tools/contracts";

// serve-sim sends raw portrait framebuffers even when iOS reports landscape.
export function deviceScreenRotation(platform: DevicePlatform, screen: DeviceScreenSize | null) {
  if (platform !== "ios" || !screen || screen.width > screen.height) return 0;
  switch (screen.orientation) {
    case "landscape_left":
      return 90;
    case "landscape_right":
      return -90;
    case "portrait_upside_down":
      return 180;
    default:
      return 0;
  }
}

export function fitDeviceFrame(aspect: number, width: number, height: number, rightInset: number) {
  const availableWidth = Math.max(0, width - rightInset);
  if (availableWidth === 0 || height === 0) return { width: 0, height: 0 };
  const byHeight = { width: height * aspect, height };
  return byHeight.width <= availableWidth
    ? byHeight
    : { width: availableWidth, height: availableWidth / aspect };
}
