import { act, render, type Screen } from "../../../test/render";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

const permissions = rs.hoisted(() => ({
  allowed: new Set<string>(),
  listeners: new Set<() => void>(),
}));

rs.mock(import("~/state/session"), () => {
  const { useSyncExternalStore } = rs.requireActual<typeof import("react")>("react");
  const canWrite = (environmentId: string | null, scope: string) =>
    scope === AuthSourceControlWriteScope && permissions.allowed.has(environmentId ?? "");
  return {
    ...rs.requireActual<typeof import("~/state/session")>("~/state/session"),
    readEnvironmentScope: canWrite,
    useEnvironmentScope: (environmentId, scope) =>
      useSyncExternalStore(
        (listener) => {
          permissions.listeners.add(listener);
          return () => permissions.listeners.delete(listener);
        },
        () => canWrite(environmentId, scope),
      ),
  };
});

rs.mock(import("~/state/pullRequests"), () => ({
  ...rs.requireActual<typeof import("~/state/pullRequests")>("~/state/pullRequests"),
  usePullRequestFilterOptions: (targets: ReadonlyArray<unknown>) => ({
    labels: [],
    authors:
      targets.length === 0
        ? []
        : [
            { login: "julius", name: "Julius", avatarUrl: null },
            { login: "theo", name: "Theo", avatarUrl: null },
          ],
    references:
      targets.length === 0
        ? []
        : [
            { reference: "#12", kind: "issue", number: 12, title: "Crash", state: "open" },
            { reference: "!12", kind: "change-request", number: 12, title: "Fix", state: "open" },
          ],
    error: null,
    isPending: false,
  }),
}));
import { PullRequestMarkdownEditor } from "./PullRequestMarkdownEditor";

import { asLocator, typeKeys, pressKeys } from "../../../test/browserActions";

const secondary = EnvironmentId.make("secondary");
const onSave = rs.fn<(next: string) => void>();
const onCancel = rs.fn<() => void>();

function setup() {
  permissions.allowed.clear();
  permissions.listeners.clear();
  onSave.mockReset();
  onCancel.mockReset();
}

function editor(options?: { value?: string; allowEmpty?: boolean }) {
  return (
    <PullRequestMarkdownEditor
      value={options?.value ?? "Original description"}
      cwd="/repo"
      environmentId={secondary}
      completionScope={{
        environmentId: secondary,
        projectId: ProjectId.make("project"),
        support: { mentions: true, referenceSigils: ["#", "!"] },
      }}
      label="Pull request description"
      saving={false}
      allowEmpty={options?.allowEmpty ?? false}
      onSave={onSave}
      onCancel={onCancel}
    />
  );
}

const openEditor = async (options?: Parameters<typeof editor>[0]) => render(editor(options));

function button(screen: Screen, label: string) {
  const match = [...screen.container.querySelectorAll("button")].find(
    (element) => element.textContent === label,
  );
  expect(match, `button ${label}`).toBeDefined();
  return match!;
}

const clickSave = (screen: Screen) => act(async () => button(screen, "Save").click());

async function grant(allowed: boolean) {
  await act(async () => {
    if (allowed) permissions.allowed.add(secondary);
    else permissions.allowed.delete(secondary);
    permissions.listeners.forEach((listener) => listener());
  });
}

it("keeps an edited draft through revocation and saves it after access returns without remounting", async () => {
  setup();
  permissions.allowed.add(secondary);
  await using screen = await openEditor();
  const textarea = screen.container.querySelector("textarea")!;
  await asLocator(textarea).clear();
  await typeKeys(textarea, "Keep these unsaved edits");

  await grant(false);
  expect(button(screen, "Save").disabled).toBe(true);
  expect(screen.container.querySelector("textarea")).toBe(textarea);

  await grant(true);
  await clickSave(screen);
  expect(onSave).toHaveBeenCalledExactlyOnceWith("Keep these unsaved edits");
});

it("follows a refreshed value until something is typed, then keeps the draft", async () => {
  setup();
  permissions.allowed.add(secondary);
  await using screen = await openEditor({ value: "First" });
  const textarea = screen.container.querySelector("textarea")!;
  await screen.rerender(editor({ value: "Second" }));
  expect(textarea.value).toBe("Second");

  await typeKeys(textarea, " and mine");
  await screen.rerender(editor({ value: "Third" }));
  expect(textarea.value).toBe("Second and mine");
});

it("completes @mentions, also in parentheses, and !references on Enter, and Escape closes the list until the next keystroke", async () => {
  setup();
  permissions.allowed.add(secondary);
  await using screen = await openEditor({ value: "" });
  const textarea = screen.container.querySelector("textarea")!;
  await typeKeys(textarea, "Thanks @ju");
  await expect.element(page.getByRole("option", { name: /julius/ })).toBeVisible();

  await pressKeys("{Enter}");
  expect(textarea.value).toBe("Thanks @julius ");
  await expect.element(page.getByRole("listbox")).not.toBeAttached();

  await typeKeys(textarea, "and @");
  await expect.element(page.getByRole("option", { name: /theo/ })).toBeVisible();
  await pressKeys("{Escape}");
  await expect.element(page.getByRole("listbox")).not.toBeAttached();
  await typeKeys(textarea, "t");
  await expect.element(page.getByRole("option", { name: /theo/ })).toBeVisible();

  await typeKeys(textarea, " fixes !1");
  await expect.element(page.getByRole("option", { name: /Fix/ })).toBeVisible();
  await pressKeys("{Enter}");
  expect(textarea.value).toBe("Thanks @julius and @t fixes !12 ");

  await typeKeys(textarea, "()");
  await pressKeys("{ArrowLeft}");
  await typeKeys(textarea, "@th");
  await expect.element(page.getByRole("option", { name: /theo/ })).toBeVisible();
  await pressKeys("{Enter}");
  expect(textarea.value).toBe("Thanks @julius and @t fixes !12 (@theo)");
  expect(textarea.selectionStart).toBe(textarea.value.length - 1);
  await expect.element(page.getByRole("listbox")).not.toBeAttached();
  expect(onCancel).not.toHaveBeenCalled();
  expect(onSave).not.toHaveBeenCalled();
});
