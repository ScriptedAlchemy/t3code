import {
  ComposerExtensionSurface,
  createComposerController,
  useComposerController,
  type ComposerActions,
  type ComposerSurfaceProps,
} from "@t3tools/plugin-api/ui";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { composerLayoutRelease } from "@t3tools/plugin-composer-layout/release";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { ComposerControl } from "./ComposerControl";

it("revokes a removed composer contribution without revoking the host or active siblings", async () => {
  const release: UiPluginRelease = {
    ...composerLayoutRelease(),
    contributions: [{ localId: "action", kind: "toolbar", order: 0 }],
  };
  const sibling: UiPluginRelease = { ...release, pluginId: "example/composer-sibling" };
  const decorator: UiPluginRelease = {
    ...release,
    pluginId: "example/composer-decorator",
    contributions: [{ localId: "frame", kind: "decorator", order: 0 }],
  };
  const registry = createComposerUiRegistry({
    format: 1,
    plugins: [
      { enabled: true, release },
      { enabled: true, release: sibling },
      { enabled: true, release: decorator },
    ],
  });
  const submit = vi.fn(() => true);
  const edit = vi.fn((_text: string) => true);
  const owner = createComposerController(
    {
      environmentId: "lease-environment",
      projectId: null,
      threadId: null,
      draftKey: "lease-draft",
      revision: 0,
      text: "",
      attachmentCount: 0,
      canEdit: true,
      canSubmit: true,
      disabledReason: null,
      isRunning: false,
    },
    { appendText: edit, replaceText: edit, requestSubmit: submit },
  );
  using _resources = {
    [Symbol.dispose]: () => {
      owner.dispose();
      registry.dispose();
    },
  };
  const captured = new Map<string, ComposerActions>();
  const capture = (name: string) =>
    function Probe({ Original }: Partial<ComposerSurfaceProps>) {
      const { actions } = useComposerController();
      return (
        <>
          <button type="button" onClick={() => captured.set(name, actions)}>
            {name}
          </button>
          {Original && <Original />}
        </>
      );
    };
  // The decorator's Original renders the host controls inside the decorator's subtree.
  function HostSend() {
    const { actions } = useComposerController();
    return (
      <button
        type="button"
        onClick={() => {
          captured.set("Host", actions);
          actions.requestSubmit();
        }}
      >
        Send
      </button>
    );
  }
  const fromCleanup = vi.fn(() => captured.get("Primary")?.appendText("during unload"));
  const primary = {
    uiPlugin: {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "web",
      activate: (onCleanup: (cleanup: () => void) => void) => onCleanup(fromCleanup),
      contributions: [{ kind: "toolbar", localId: "action", Component: capture("Primary") }],
    },
  };
  const unregister = registry.register(release, primary);
  registry.register(sibling, {
    uiPlugin: {
      pluginId: sibling.pluginId,
      releaseId: sibling.releaseId,
      hostApiVersion: sibling.hostApiVersion,
      target: "web",
      contributions: [{ kind: "toolbar", localId: "action", Component: capture("Sibling") }],
    },
  });
  const unregisterDecorator = registry.register(decorator, {
    uiPlugin: {
      pluginId: decorator.pluginId,
      releaseId: decorator.releaseId,
      hostApiVersion: decorator.hostApiVersion,
      target: "web",
      contributions: [{ kind: "decorator", localId: "frame", Component: capture("Decorator") }],
    },
  });
  const view = (show: boolean) =>
    show ? (
      <ComposerExtensionSurface
        registry={registry}
        controller={owner.controller}
        ActionButton={ComposerControl}
      >
        <HostSend />
      </ComposerExtensionSurface>
    ) : null;
  // The public composition boundary needs no router or application connection.
  await using screen = await render(view(true), { router: false });
  await screen.getByRole("button", { name: "Primary" }).click();
  await screen.getByRole("button", { name: "Sibling" }).click();
  const first = captured.get("Primary")!;
  const activeSibling = captured.get("Sibling")!;
  expect(first.appendText("while registered")).toBe(true);

  // Reloading the release replaces its registration. Actions kept from the old one stay revoked.
  await act(() => {
    unregister();
    registry.register(release, primary);
  });
  expect(fromCleanup).toHaveReturnedWith(false);
  expect(first.requestSubmit()).toBe(false);
  expect(first.replaceText("stale")).toBe(false);
  expect(activeSibling.appendText("still mounted")).toBe(true);
  await screen.getByRole("button", { name: "Primary" }).click();
  const next = captured.get("Primary")!;
  expect(next).not.toBe(first);
  expect(next.appendText("new registration")).toBe(true);
  await screen.getByRole("button", { name: "Decorator" }).click();
  await screen.getByRole("button", { name: "Send" }).click();
  expect(submit).toHaveBeenCalledTimes(1);

  // Host controls keep the host controller, not the lease of a contribution they render inside.
  const host = captured.get("Host")!;
  const decoratorActions = captured.get("Decorator")!;
  expect(host).toBe(owner.controller.actions);
  await act(() => unregisterDecorator());
  expect(decoratorActions.requestSubmit()).toBe(false);
  expect(host.requestSubmit()).toBe(true);

  // Unmounting the surface revokes every contribution, but not the host's own controller.
  await screen.rerender(view(false));
  expect(next.appendText("after unmount")).toBe(false);
  expect(activeSibling.requestSubmit()).toBe(false);
  expect(host.requestSubmit()).toBe(true);
  expect(submit).toHaveBeenCalledTimes(3);
  expect(edit.mock.calls.map(([text]) => text)).toEqual([
    "while registered",
    "still mounted",
    "new registration",
  ]);
});
