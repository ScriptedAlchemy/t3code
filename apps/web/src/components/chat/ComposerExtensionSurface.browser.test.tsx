import {
  ComposerExtensionSurface,
  createComposerController,
  useComposerController,
  type ComposerActionButtonProps,
  type ComposerActions,
  type ComposerSurfaceProps,
} from "@t3tools/plugin-api/ui";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { useLayoutEffect } from "react";
import { expect, it, rs } from "@rstest/core";

import { composerLayoutRelease } from "../../../test/uiReleases.ts";
import { act, render } from "../../../test/render";
import { ComposerControl } from "./ComposerControl";
import { within } from "@testing-library/dom";

it("revokes a removed composer contribution without revoking the host or active siblings", async () => {
  const release: UiPluginRelease = {
    ...composerLayoutRelease,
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
  const submit = rs.fn(() => true);
  const edit = rs.fn((_text: string) => true);
  const choose = rs.fn(() => true);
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
      interactionMode: "default",
      modelSelection: null,
      availableModels: [],
    },
    {
      appendText: edit,
      replaceText: edit,
      requestSubmit: submit,
      requestInteractionMode: choose,
      requestModelSelection: choose,
    },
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
  const fromCleanup = rs.fn(() => captured.get("Primary")?.appendText("during unload"));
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
        renderContribution={(entry, children) => <div data-owner={entry.pluginId}>{children}</div>}
        ActionButton={ComposerControl}
      >
        <HostSend />
      </ComposerExtensionSurface>
    ) : null;
  // The public composition boundary needs no router or application connection.
  await using screen = await render(view(true), { router: false });
  for (const [name, expected] of [
    ["Primary", release],
    ["Sibling", sibling],
    ["Decorator", decorator],
  ] as const) {
    const element = within(screen.container).getByRole("button", {
      name,
    });
    expect(element.closest("[data-owner]")?.getAttribute("data-owner")).toBe(expected.pluginId);
  }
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
  expect(first.requestInteractionMode("plan")).toBe(false);
  expect(first.requestModelSelection({ instanceId: "codex", model: "gpt-5.5" })).toBe(false);
  expect(choose).not.toHaveBeenCalled();
  expect(activeSibling.requestInteractionMode("plan")).toBe(true);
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

function createToolbarOwner(submit: () => boolean) {
  return createComposerController(
    {
      environmentId: "button-environment",
      projectId: null,
      threadId: null,
      draftKey: "button-draft",
      revision: 0,
      text: "",
      attachmentCount: 0,
      canEdit: true,
      canSubmit: true,
      disabledReason: null,
      isRunning: false,
      interactionMode: "default",
      modelSelection: null,
      availableModels: [],
    },
    {
      appendText: () => true,
      replaceText: () => true,
      requestSubmit: submit,
      requestInteractionMode: () => true,
      requestModelSelection: () => true,
    },
  );
}

it("only lets a committed toolbar submit through its current controller", async () => {
  const release: UiPluginRelease = {
    ...composerLayoutRelease,
    contributions: [{ localId: "action", kind: "toolbar", order: 0 }],
  };
  const registry = createComposerUiRegistry({
    format: 1,
    plugins: [{ enabled: true, release }],
  });
  const submit = rs.fn(() => true);
  const nextSubmit = rs.fn(() => true);
  const owner = createToolbarOwner(submit);
  const next = createToolbarOwner(nextSubmit);
  using _resources = {
    [Symbol.dispose]: () => {
      owner.dispose();
      next.dispose();
      registry.dispose();
    },
  };
  const pending = Promise.withResolvers<void>();
  let ready = false;
  const suspended = new Set<ComposerActions>();
  const committed: ComposerActions[] = [];
  function Toolbar() {
    const { actions } = useComposerController();
    useLayoutEffect(() => {
      committed.push(actions);
    }, [actions]);
    if (!ready) {
      suspended.add(actions);
      throw pending.promise;
    }
    return null;
  }
  registry.register(release, {
    uiPlugin: {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "web",
      contributions: [{ kind: "toolbar", localId: "action", Component: Toolbar }],
    },
  });
  const view = (host: typeof owner) => (
    <ComposerExtensionSurface
      registry={registry}
      controller={host.controller}
      ActionButton={ComposerControl}
    />
  );
  await using screen = await render(view(owner), { router: false, locale: false });
  await screen.rerender(null);
  expect(suspended.size).toBeGreaterThan(0);
  for (const actions of suspended) expect(actions.requestSubmit()).toBe(false);

  suspended.clear();
  await screen.rerender(view(owner));
  expect(suspended.size).toBeGreaterThan(0);
  await act(() => {
    ready = true;
    pending.resolve();
  });
  const first = committed.at(-1)!;
  expect(first.requestSubmit()).toBe(true);
  await screen.rerender(view(next));
  for (const actions of suspended) expect(actions.requestSubmit()).toBe(false);
  expect(first.requestSubmit()).toBe(false);
  expect(committed.at(-1)!.requestSubmit()).toBe(true);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(nextSubmit).toHaveBeenCalledTimes(1);
});

it("gives the host ActionButton the host controller and plugin children their own lease", async () => {
  const release: UiPluginRelease = {
    ...composerLayoutRelease,
    contributions: [{ localId: "action", kind: "toolbar", order: 0 }],
  };
  const sibling: UiPluginRelease = { ...release, pluginId: "example/composer-sibling" };
  const registry = createComposerUiRegistry({
    format: 1,
    plugins: [
      { enabled: true, release },
      { enabled: true, release: sibling },
    ],
  });
  const submit = rs.fn(() => true);
  const owner = createToolbarOwner(submit);
  using _resources = {
    [Symbol.dispose]: () => {
      owner.dispose();
      registry.dispose();
    },
  };
  const captured = new Map<string, ComposerActions>();
  function HostActionButton(props: ComposerActionButtonProps) {
    const { actions } = useComposerController();
    return (
      <ComposerControl
        {...props}
        title={typeof props.children === "string" ? props.children : undefined}
        onClick={() => {
          captured.set("Host", actions);
          props.onClick();
        }}
      />
    );
  }
  function PluginLabel() {
    const { actions } = useComposerController();
    useLayoutEffect(() => {
      captured.set("Child", actions);
    }, [actions]);
    return <span>Plugin action</span>;
  }
  function PluginToolbar({ parts }: ComposerSurfaceProps) {
    const { actions } = useComposerController();
    return (
      <>
        <parts.ActionButton
          data-testid="plugin-action"
          onClick={() => captured.set("Plugin", actions)}
        >
          <PluginLabel />
        </parts.ActionButton>
        <parts.ActionButton onClick={() => captured.set("Text", actions)}>
          Run text action
        </parts.ActionButton>
      </>
    );
  }
  function SiblingToolbar({ parts }: ComposerSurfaceProps) {
    const { actions } = useComposerController();
    return (
      <parts.ActionButton
        aria-label="Sibling action"
        disabled={false}
        onClick={() => captured.set("Sibling", actions)}
      />
    );
  }
  const uiPlugin = (from: UiPluginRelease, Component: typeof PluginToolbar) => ({
    uiPlugin: {
      pluginId: from.pluginId,
      releaseId: from.releaseId,
      hostApiVersion: from.hostApiVersion,
      target: "web" as const,
      contributions: [{ kind: "toolbar" as const, localId: "action", Component }],
    },
  });
  const unregister = registry.register(release, uiPlugin(release, PluginToolbar));
  registry.register(sibling, uiPlugin(sibling, SiblingToolbar));
  await using screen = await render(
    <ComposerExtensionSurface
      registry={registry}
      controller={owner.controller}
      ActionButton={HostActionButton}
    >
      <span>Host controls</span>
    </ComposerExtensionSurface>,
    { router: false, locale: false },
  );

  const pluginButton = screen.getByRole("button", { name: "Plugin action" });
  await expect.element(pluginButton).toHaveAttribute("data-testid", "plugin-action");
  await pluginButton.click();
  const host = captured.get("Host")!;
  const plugin = captured.get("Plugin")!;
  const child = captured.get("Child")!;
  expect(host).toBe(owner.controller.actions);
  expect(plugin).not.toBe(host);
  expect(child).toBe(plugin);
  const textButton = screen.getByRole("button", { name: "Run text action" });
  await expect.element(textButton).toHaveAttribute("title", "Run text action");
  await textButton.click();
  const textCallback = captured.get("Text")!;
  expect(textCallback).toBe(plugin);
  await screen.getByRole("button", { name: "Sibling action" }).click();
  const activeSibling = captured.get("Sibling")!;

  // Removing the contribution revokes its callback and child actions, not the host's or a sibling's.
  await act(() => {
    unregister();
    expect(host.requestSubmit()).toBe(true);
  });
  expect(plugin.requestSubmit()).toBe(false);
  expect(child.requestSubmit()).toBe(false);
  expect(textCallback.requestSubmit()).toBe(false);
  expect(host.requestSubmit()).toBe(true);
  expect(activeSibling.requestSubmit()).toBe(true);
  expect(submit).toHaveBeenCalledTimes(3);
});
