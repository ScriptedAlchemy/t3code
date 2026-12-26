import { asLocator, pressKeys } from "../../test/browserActions";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";

// The socket is the only fake layer.
rs.mock("../../../../packages/client-runtime/src/connection/driver.ts", () => {
  const [actual, { fakeDriver }, Layer] = [
    rs.requireActual<typeof import("../../../../packages/client-runtime/src/connection/driver.ts")>(
      "../../../../packages/client-runtime/src/connection/driver.ts",
    ),
    rs.requireActual<typeof import("../../test/fakeEnvironment")>("../../test/fakeEnvironment"),
    rs.requireActual<typeof import("effect/Layer")>("effect/Layer"),
  ];
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

rs.mock(import("~/state/server"), () => {
  const actual = rs.requireActual<typeof import("~/state/server")>("~/state/server");
  const { Atom } = rs.requireActual<typeof import("effect/reactivity")>("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = rs.requireActual<
    typeof import("@t3tools/shared/keybindings")
  >("@t3tools/shared/keybindings");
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
  await page.viewport(1400, 900);
  const path = (id: string) => `/${ENVIRONMENT_ID}/${id}`;
  await using app = await openApp(path(first.id));
  const composer = page.getByTestId("composer-editor");
  await asLocator(composer).click();
  await pressKeys("{Control>}e{/Control}");
  await rs.waitFor(() => expect(app.router.history.location.pathname).toBe(path(second.id)));
  await asLocator(composer).click();
  await pressKeys("{Control>}e{/Control}");
  await rs.waitFor(() => expect(app.router.history.location.pathname).toBe(path(third.id)));
  await asLocator(composer).click();
  await pressKeys("{Control>}q{/Control}");
  await rs.waitFor(() => expect(app.router.history.location.pathname).toBe(path(second.id)));

  const input = document.createElement("input");
  document.body.append(input);
  using _input = { [Symbol.dispose]: () => input.remove() };
  for (const attribute of ["data-keybinding-capture", "data-terminal-owner"]) {
    input.setAttribute(attribute, attribute === "data-terminal-owner" ? "drawer" : "");
    input.focus();
    await pressKeys("{Control>}e{/Control}");
    expect(app.router.history.location.pathname).toBe(path(second.id));
    input.removeAttribute(attribute);
  }

  // A focused widget that claims a thread jump (the SSH host suggestions) keeps it.
  input.addEventListener("keydown", (event) => event.stopPropagation());
  input.focus();
  await pressKeys("{Meta>}1{/Meta}");
  expect(app.router.history.location.pathname).toBe(path(second.id));
});
