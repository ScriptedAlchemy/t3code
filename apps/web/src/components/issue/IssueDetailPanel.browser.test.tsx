import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IssueDetail } from "@t3tools/contracts/issue";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import { act, render } from "../../../test/render";
const detail = rs.hoisted(() => ({
  tracker: "github",
  host: "github.com",
  scope: "owner/repo",
  key: "7",
  displayKey: "#7",
  title: "Something is broken",
  url: "https://github.com/owner/repo/issues/7",
  author: null,
  state: { category: "open", name: "Open" },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
  projectId: "project-1",
  projectTitle: "Project",
  writable: true,
  capabilities: {
    create: false,
    edit: true,
    comment: false,
    labels: true,
    assignees: true,
    reactions: false,
    templates: false,
    linkedPullRequests: false,
    events: false,
    search: false,
  },
  viewerPermissions: {
    setState: false,
    comment: false,
    edit: true,
    labels: true,
    assignees: true,
  },
  states: [],
  viewer: null,
  body: "",
  comments: [],
  commentsCursor: null,
  events: [],
  linkedPullRequests: [],
})) as unknown as IssueDetail;

const state = rs.hoisted(() => ({
  openLink: rs.fn(async () => {}),
  comment: rs.fn(async (_value: unknown): Promise<AsyncResult.AsyncResult<void, string>> =>
    AsyncResult.success(undefined),
  ),
  update: rs.fn(async (_value: unknown): Promise<AsyncResult.AsyncResult<void, string>> =>
    AsyncResult.success(undefined),
  ),
}));

rs.mock(import("~/browser/useOpenLink"), () => ({ useOpenLink: () => state.openLink }));
rs.mock(import("~/state/use-atom-command"), () => {
  const actual = rs.requireActual<typeof import("~/state/use-atom-command")>(
    "~/state/use-atom-command",
  );
  const { issueEnvironment } = rs.requireActual<typeof import("~/state/issues")>("~/state/issues");
  return {
    useAtomCommand: ((command, options) =>
      command.label === issueEnvironment.comment.label
        ? state.comment
        : command.label === issueEnvironment.update.label
          ? state.update
          : actual.useAtomCommand(command, options)) as typeof actual.useAtomCommand,
  };
});
rs.mock(import("~/state/session"), () => ({
  ...rs.requireActual<typeof import("~/state/session")>("~/state/session"),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
rs.mock(import("~/state/issues"), () => {
  const { Atom } = rs.requireActual<typeof import("effect/reactivity")>("effect/reactivity");
  const Cause = rs.requireActual<typeof import("effect/Cause")>("effect/Cause");
  const actual = rs.requireActual<typeof import("~/state/issues")>("~/state/issues");
  const detailAtom = Atom.make(AsyncResult.success(detail));
  const serviceDeskDetail = {
    ...detail,
    tracker: "jira",
    host: "example.atlassian.net",
    scope: "SUP",
    key: "SUP-12",
    displayKey: "SUP-12",
    url: "https://example.atlassian.net/browse/SUP-12",
    capabilities: { ...detail.capabilities, comment: true },
    viewerPermissions: { ...detail.viewerPermissions, comment: true },
    commentAudiences: true,
  };
  const serviceDeskAtom = Atom.make(AsyncResult.success(serviceDeskDetail));
  const otherIssueAtom = Atom.make(
    AsyncResult.success({
      ...serviceDeskDetail,
      key: "SUP-13",
      displayKey: "SUP-13",
      url: "https://example.atlassian.net/browse/SUP-13",
    }),
  );
  const candidatesAtom = Atom.make(
    AsyncResult.success({
      labels: [
        { name: "bug", color: "d73a4a", description: null },
        { name: "docs", color: "0075ca", description: "API مفتاح الوصول إلى الخدمة" },
      ],
      assignees: [
        { id: "1", login: "alice", name: null, avatarUrl: null },
        { id: "2", login: "bob", name: null, avatarUrl: null },
      ],
      truncated: false,
    }),
  );
  const failedAtom = Atom.make(
    AsyncResult.failure(Cause.fail("This tracker has no working credentials.")),
  );
  const allowed = Atom.make(true);
  return {
    ...actual,
    issueEnvironment: {
      ...actual.issueEnvironment,
      detail: (({ input }: { input: { key: string } }) =>
        input.key === "SUP-12"
          ? serviceDeskAtom
          : input.key === "SUP-13"
            ? otherIssueAtom
            : input.key === "404"
              ? failedAtom
              : detailAtom) as never,
      candidates: (() => candidatesAtom) as never,
      comment: { ...actual.issueEnvironment.comment, permissionAtom: () => allowed },
    },
  };
});
import { issueEnvironment } from "~/state/issues";
import { RightPanelSheet } from "../RightPanelSheet";
import { IssueDetailPanel } from "./IssueDetailPanel";

import { asLocator, typeKeys, pressKeys } from "../../../test/browserActions";
import { within } from "@testing-library/dom";

const reference = {
  projectId: "project-1" as never,
  tracker: "github" as never,
  scope: "owner/repo",
  key: "7",
};

function setComments(comments: IssueDetail["comments"]) {
  state.openLink.mockClear();
  (detail as { comments: unknown }).comments = comments;
}

describe("IssueDetailPanel", () => {
  it("keeps the title draft when Escape dismisses IME candidates", async () => {
    setComments([]);
    const onCloseSheet = rs.fn();
    await using _screen = await render(
      <RightPanelSheet open animationDurationMs={0} onClose={onCloseSheet}>
        <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />
      </RightPanelSheet>,
    );
    await page.getByRole("button", { name: "Edit title" }).click();
    const input = page.getByRole("textbox", { name: "Issue title" });
    await input.fill("Draft title");

    for (const composing of [{ isComposing: true }, { keyCode: 229 }]) {
      const escape = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
        ...composing,
      });
      await act(() =>
        within(document.body).getByRole("textbox", { name: "Issue title" }).dispatchEvent(escape),
      );
      expect(onCloseSheet).not.toHaveBeenCalled();
      await expect.element(input).toHaveValue("Draft title");
      expect(escape.defaultPrevented).toBe(false);
    }
    await pressKeys("{Escape}");
    await expect.element(input).not.toBeAttached();
    expect(onCloseSheet).not.toHaveBeenCalled();
  });

  it("returns focus to Edit title after submitting the title", async () => {
    setComments([]);
    state.update.mockClear();
    await using _screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );
    const editTitleButton = page.getByRole("button", { name: "Edit title" });
    const input = page.getByRole("textbox", { name: "Issue title" });
    for (const title of [null, "", "Renamed issue"]) {
      await act(() =>
        (
          within(document.body).getByRole("button", {
            name: "Edit title",
          }) as HTMLElement
        ).click(),
      );
      await expect.element(input).toBeFocused();
      if (title !== null) {
        await asLocator(input).clear();
        if (title) await typeKeys(input, title);
      }
      await pressKeys("{Enter}");
      await expect.element(input).not.toBeAttached();
      await expect.element(editTitleButton).toBeFocused();
    }
    expect(state.update).toHaveBeenCalledOnce();
    expect(state.update).toHaveBeenCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ title: "Renamed issue" }) }),
    );
  });

  it.each([
    { heading: "Something is broken", edit: "Edit title" },
    { heading: "Description", edit: "Edit description" },
  ])("shows $edit while the pointer is over its heading", async ({ heading, edit }) => {
    setComments([]);
    await using _screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );
    const reveal = within(document.body).getByRole("button", {
      name: edit,
    }).parentElement!;
    await expect.element(asLocator(reveal)).toHaveCSS("opacity", "0");
    await page.getByText(heading, { exact: true }).hover();
    await expect.element(asLocator(reveal)).toHaveCSS("opacity", "1");
  });

  it("expands a collapsed description when editing starts", async () => {
    setComments([]);
    await using _screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );
    const section = page.getByRole("button", { name: "Description", exact: true });
    await asLocator(section).click();
    await expect.element(section).toHaveAttribute("aria-expanded", "false");
    await page.getByRole("button", { name: "Edit description" }).click();
    await expect.element(section).toHaveAttribute("aria-expanded", "true");
    await expect.element(page.getByRole("textbox", { name: "Description" })).toBeVisible();
  });

  it("leaves focus and a newly opened editor alone when the title finishes saving", async () => {
    setComments([]);
    const saved = Promise.withResolvers<AsyncResult.AsyncResult<void, string>>();
    state.update.mockClear().mockImplementationOnce(() => saved.promise);
    await using _screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );
    const input = page.getByRole("textbox", { name: "Issue title" });
    const editDescriptionButton = page.getByRole("button", { name: "Edit description" });
    await act(() =>
      (
        within(document.body).getByRole("button", {
          name: "Edit title",
        }) as HTMLElement
      ).click(),
    );
    await asLocator(input).clear();
    await typeKeys(input, "Renamed issue");
    await pressKeys("{Enter}");
    await rs.waitFor(() => expect(state.update).toHaveBeenCalledOnce());
    await act(() =>
      (
        within(document.body).getByRole("button", {
          name: "Edit description",
        }) as HTMLElement
      ).focus(),
    );

    await act(async () => saved.resolve(AsyncResult.success(undefined)));
    await expect.element(input).not.toBeAttached();
    await expect.element(editDescriptionButton).toBeFocused();

    // An editor opened after the save was sent stays open and keeps focus.
    const savedAgain = Promise.withResolvers<AsyncResult.AsyncResult<void, string>>();
    state.update.mockImplementationOnce(() => savedAgain.promise);
    await page.getByRole("button", { name: "Edit title" }).click();
    await typeKeys(input, " again");
    await pressKeys("{Enter}");
    await editDescriptionButton.click();
    const description = page.getByRole("textbox", { name: "Description" });
    await typeKeys(description, "Steps");
    await expect.element(input).toBeDisabled();
    await act(async () => savedAgain.resolve(AsyncResult.success(undefined)));
    await expect.element(input).not.toBeAttached();
    await expect.element(description).toBeFocused();
    await expect.element(description).toHaveValue("Steps");
  });

  it("keeps a typed description while the title is edited and saved", async () => {
    setComments([]);
    const registry = AtomRegistry.make();
    // Linear puts the title in the issue's URL, so the refresh after a save changes both.
    state.update.mockClear().mockImplementationOnce(async () => {
      const refreshed = {
        ...detail,
        title: "Something is broken again",
        url: `${detail.url}/again`,
      };
      const detailAtom = issueEnvironment.detail({
        environmentId: EnvironmentId.make("env-1"),
        input: reference,
      });
      registry.set(detailAtom as never, AsyncResult.success(refreshed) as never);
      return AsyncResult.success(undefined);
    });
    await using _screen = await render(
      <RegistryContext value={registry}>
        <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />
      </RegistryContext>,
    );
    const title = page.getByRole("textbox", { name: "Issue title" });
    const description = page.getByRole("textbox", { name: "Description" });
    await page.getByRole("button", { name: "Edit description" }).click();
    await typeKeys(description, "Steps to reproduce");

    await page.getByRole("button", { name: "Edit title" }).click();
    await expect.element(description).toHaveValue("Steps to reproduce");

    await typeKeys(title, " again");
    await pressKeys("{Enter}");
    await expect.element(title).not.toBeAttached();
    await expect
      .element(page.getByRole("heading", { name: "Something is broken again" }))
      .toBeVisible();
    await expect.element(description).toHaveValue("Steps to reproduce");

    await page.getByRole("button", { name: "Edit title" }).click();
    await typeKeys(title, " today");
    await page.getByRole("button", { name: "Save" }).last().click();
    await expect.element(description).not.toBeAttached();
    await expect.element(title).toHaveValue("Something is broken again today");
    expect(state.update.mock.calls).toEqual([
      [expect.objectContaining({ input: { ...reference, title: "Something is broken again" } })],
      [expect.objectContaining({ input: { ...reference, body: "Steps to reproduce" } })],
    ]);
  });

  it("keeps an unsent draft and its audience across issues until it posts", async () => {
    state.comment.mockClear();
    state.comment.mockResolvedValueOnce(AsyncResult.failure(Cause.fail("Try again")));
    const panel = (key: string) => (
      <IssueDetailPanel
        key={key}
        environmentId={EnvironmentId.make("draft-env")}
        reference={{ ...reference, tracker: "jira" as never, scope: "SUP", key }}
      />
    );
    const body = "The billing portal is available again.";
    await using screen = await render(panel("SUP-12"));
    const field = screen.getByRole("textbox", { name: "Add a comment" });
    const send = screen.getByRole("button", { name: "Comment", exact: true });
    const internal = screen.getByRole("button", { name: "Internal note" });
    const reply = screen.getByRole("button", { name: "Reply to customer" });

    await asLocator(field).fill(body);
    await pressKeys("{Control>}{Alt>}{Enter}{/Alt}{/Control}");
    expect(state.comment).not.toHaveBeenCalled();
    await internal.click();
    await page.getByRole("menuitemradio", { name: "Reply to customer" }).click();

    await screen.rerender(panel("SUP-13"));
    await expect.element(field).toHaveValue("");
    await expect.element(internal).toBeAttached();

    await screen.rerender(panel("SUP-12"));
    await expect.element(field).toHaveValue(body);
    await expect.element(reply).toBeAttached();
    await send.click();
    await expect.element(send).toBeEnabled();
    await expect.element(field).toHaveValue(body);

    await send.click();
    await expect.element(field).toHaveValue("");
    await expect.element(field).toBeFocused();
    await expect.element(internal).toBeAttached();
    expect(state.comment).toHaveBeenLastCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ body, audience: "public" }) }),
    );
  });

  it("lays a right-to-left issue title out right to left", async () => {
    setComments([]);
    const title = detail.title;
    (detail as { title: string }).title = "إصلاح تحميل الصور في صفحة الإعدادات (v2)";
    try {
      await using _screen = await render(
        <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
      );
      await expect
        .element(page.getByRole("heading", { level: 2, name: /إصلاح تحميل الصور/ }))
        .toHaveAttribute("dir", "rtl");
    } finally {
      (detail as { title: string }).title = title;
    }
  });

  it("lays a mostly right-to-left label description out right to left", async () => {
    setComments([]);
    await using _screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );
    await page.getByRole("combobox", { name: "Change labels" }).click();
    const description = page.getByText("API مفتاح الوصول إلى الخدمة", { exact: true });
    await expect.element(description).toBeVisible();
    expect(
      getComputedStyle(within(document.body).getByText("API مفتاح الوصول إلى الخدمة")).direction,
    ).toBe("rtl");
  });

  it("offers the issue on GitHub when it fails to load", async () => {
    await using _screen = await render(
      <IssueDetailPanel
        environmentId={"env-1" as never}
        reference={{ ...reference, host: "github.com", key: "404" }}
        url="https://github.com/owner/repo/issues/404#issuecomment-1"
      />,
    );
    await expect.element(page.getByText("Could not load this issue")).toBeVisible();
    await expect
      .element(page.getByRole("link", { name: "Open on GitHub" }))
      .toHaveAttribute("href", "https://github.com/owner/repo/issues/404#issuecomment-1");
  });
});
