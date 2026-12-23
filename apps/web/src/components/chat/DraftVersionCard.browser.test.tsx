import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { openDraftTab } from "../../../test/draftTab";
import { render } from "../../../test/render";
import { visibleDraftVersions } from "../../composerDraftRules";
import { saveComposerDrafts, useComposerDraftStore } from "../../composerDraftStore";
import { readDraftVersions } from "../../composerDraftVersions";
import { DraftVersionNotices } from "./DraftVersionCard";

const ref = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};
const saved = () =>
  visibleDraftVersions(readDraftVersions(localStorage), scopedThreadKey(ref))
    .map(({ content }) => (content as { prompt: string }).prompt)
    .toSorted();

it("the Discard question closes when the other tab's text changes", async () => {
  const other = await openDraftTab(ref);
  await other.type("Same start");
  await other.save();
  const store = useComposerDraftStore.getState;
  await vi.waitFor(() => expect(store().getComposerDraft(ref)?.prompt).toBe("Same start"));
  // An open menu keeps the other tab from taking over this one's text.
  await other.openMenu();
  store().setPrompt(ref, "Mine");
  saveComposerDrafts();
  await other.type("Short");
  await other.save();
  await using _screen = await render(<DraftVersionNotices target={ref} onShown={() => {}} />);
  const card = page.getByRole("region", { name: "Another version of this draft" });
  await expect.element(card.getByText("Short")).toBeVisible();
  await card.getByRole("button", { name: "Discard" }).click();
  await expect.element(page.getByRole("alertdialog")).toBeInTheDocument();
  await other.type("New work in the other window");
  await other.save();
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  expect(saved()).toEqual(["Mine", "New work in the other window"]);
});
