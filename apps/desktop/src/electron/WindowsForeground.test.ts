import { assert, describe, it } from "effect-rstest";
import { rs } from "@rstest/core";

import {
  activateWindowsForegroundWithApi,
  type WindowsForegroundApi,
} from "./WindowsForeground.ts";

function nativeHandle(value: bigint, bytes = 8): Buffer {
  const handle = Buffer.alloc(bytes);
  if (bytes === 8) handle.writeBigUInt64LE(value);
  else handle.writeUInt32LE(Number(value));
  return handle;
}

function makeApi(input: {
  readonly foregroundWindow?: bigint;
  readonly currentThreadId?: number;
  readonly foregroundThreadId?: number;
  readonly attached?: boolean;
  readonly activated?: boolean;
}) {
  return {
    getCurrentThreadId: rs.fn(() => input.currentThreadId ?? 10),
    getForegroundWindow: rs.fn(() => input.foregroundWindow ?? 99n),
    getWindowClassName: rs.fn(() => "Chrome_WidgetWin_1"),
    getWindowThreadId: rs.fn(() => input.foregroundThreadId ?? 20),
    getWindowThreadAndProcessId: rs.fn(() => ({
      threadId: input.foregroundThreadId ?? 20,
      processId: 500,
    })),
    getWindowText: rs.fn(() => ""),
    getWindowRect: rs.fn(() => undefined),
    getProcessImagePath: rs.fn(() => ""),
    isKeyDown: rs.fn(() => false),
    attachThreadInput: rs.fn((_source, _target, attach) =>
      attach ? (input.attached ?? true) : true,
    ),
    setForegroundWindow: rs.fn(() => input.activated ?? true),
  } satisfies WindowsForegroundApi;
}

describe("Windows foreground activation", () => {
  it.each([8])("activates a %i-byte native window handle", (bytes) => {
    const api = makeApi({});
    const handle = nativeHandle(41n, bytes);

    assert.isTrue(activateWindowsForegroundWithApi(handle, api));

    assert.deepEqual(api.attachThreadInput.mock.calls, [
      [10, 20, true],
      [10, 20, false],
    ]);
    assert.deepEqual(api.setForegroundWindow.mock.calls, [[41n]]);
  });
});
