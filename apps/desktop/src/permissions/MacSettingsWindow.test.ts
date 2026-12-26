import * as NodeEvents from "node:events";
import { beforeEach, expect, it, rs } from "@rstest/core";
import { watchMacSettingsWindow } from "./MacSettingsWindow.ts";

const mocks = rs.hoisted(() => ({ spawn: rs.fn() }));
rs.mock("node:child_process", () => ({ spawn: mocks.spawn }));
let child: NodeEvents.EventEmitter & {
  stdin: { on: ReturnType<typeof rs.fn>; end: ReturnType<typeof rs.fn> };
  stdout: NodeEvents.EventEmitter & { setEncoding: ReturnType<typeof rs.fn> };
  kill: ReturnType<typeof rs.fn>;
};
beforeEach(() => {
  child = Object.assign(new NodeEvents.EventEmitter(), {
    stdin: { on: rs.fn(), end: rs.fn() },
    stdout: Object.assign(new NodeEvents.EventEmitter(), { setEncoding: rs.fn() }),
    kill: rs.fn(),
  });
  mocks.spawn.mockReturnValue(child);
});
it("decodes partial updates and stops the one watcher process on disposal", () => {
  const changed = rs.fn();
  const unavailable = rs.fn();
  const stop = watchMacSettingsWindow(changed, unavailable);
  const state = { x: 10, y: 20, width: 723, height: 719, frontmost: true };
  const line = JSON.stringify(state);
  child.stdout.emit("data", line.slice(0, 8));
  expect(changed).not.toHaveBeenCalled();
  child.stdout.emit("data", line.slice(8) + "\nnull\n");
  expect(changed.mock.calls).toEqual([[state], [null]]);
  stop();
  expect(child.kill).toHaveBeenCalledOnce();
  child.emit("exit", 0);
  expect(changed).toHaveBeenCalledTimes(2);
});
