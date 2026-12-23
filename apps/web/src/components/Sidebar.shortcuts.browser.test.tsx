import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";
import * as actualPackagesClientRuntimeSrcConnectionDriver from "../../../../packages/client-runtime/src/connection/driver.ts" with {
  rstest: "importActual",
};
import * as testFakeEnvironment from "../../test/fakeEnvironment" with { rstest: "importActual" };
import * as effectLayer from "effect/Layer" with { rstest: "importActual" };
import * as actualStateServer from "~/state/server" with { rstest: "importActual" };
import * as effectReactivity from "effect/reactivity" with { rstest: "importActual" };
import * as t3toolsSharedKeybindings from "@t3tools/shared/keybindings" with {
  rstest: "importActual",
};
import { asLocator, pressKeys } from "../../test/browserActions";

// The socket is the only fake layer.
rs.mock("../../../../packages/client-runtime/src/connection/driver.ts", () => {
  const [actual, { fakeDriver }, Layer] = [
    actualPackagesClientRuntimeSrcConnectionDriver,
    testFakeEnvironment,
    effectLayer,
  ];
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

rs.mock(import("~/state/server"), () => {
  const actual = actualStateServer;
  const { Atom } = effectReactivity;
  const { compileResolvedKeybindingsConfig } = t3toolsSharedKeybindings;
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+shift+]", command: "thread.next", when: "!previewFocus && !previewOpen" },
    { key: "mod+1", command: "thread.jump.1", when: "!previewFocus" },
    { key: "ctrl+e", command: "thread.next", when: "!terminalFocus" },
    { key: "ctrl+q", command: "thread.previous", when: "!terminalFocus" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(keybindings) };
});

it("keeps custom thread shortcuts working after the composer takes focus", async () => {
  const first = threadWithHistory("thread-a", 1);
  const second = threadWithHistory("thread-b", 1);
  const third = threadWithHistory("thread-c", 1);
  const threads = [first, second, third];
  using _environment = installFakeEnvironment(threads);
  using _platform = rs.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const path = (id: string) => `/${ENVIRONMENT_ID}/${id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [path(first.id)] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const composer = page.getByTestId("composer-editor");
  await asLocator(composer).click();
  await pressKeys("{Control>}e{/Control}");
  await rs.waitFor(() => expect(router.history.location.pathname).toBe(path(second.id)));
  await asLocator(composer).click();
  await pressKeys("{Control>}e{/Control}");
  await rs.waitFor(() => expect(router.history.location.pathname).toBe(path(third.id)));
  await asLocator(composer).click();
  await pressKeys("{Control>}q{/Control}");
  await rs.waitFor(() => expect(router.history.location.pathname).toBe(path(second.id)));

  const input = document.createElement("input");
  document.body.append(input);
  using _input = { [Symbol.dispose]: () => input.remove() };
  for (const attribute of ["data-keybinding-capture", "data-terminal-owner"]) {
    input.setAttribute(attribute, attribute === "data-terminal-owner" ? "drawer" : "");
    input.focus();
    await pressKeys("{Control>}e{/Control}");
    expect(router.history.location.pathname).toBe(path(second.id));
    input.removeAttribute(attribute);
  }

  // A focused widget that claims a thread jump (the SSH host suggestions) keeps it.
  input.addEventListener("keydown", (event) => event.stopPropagation());
  input.focus();
  await pressKeys("{Meta>}1{/Meta}");
  expect(router.history.location.pathname).toBe(path(second.id));
});
