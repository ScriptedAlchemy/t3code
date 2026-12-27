import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import { openDraftTab } from "../../../test/draftTab";
import { render } from "../../../test/render";
import { visibleDraftVersions } from "../../composerDraftRules";
import { saveComposerDrafts, useComposerDraftStore } from "../../composerDraftStore";
import { draftHistory } from "../../composerDraftHistory";
import { isSentMessage } from "../../composerDraftVersions";
import { DraftVersionNotices } from "./DraftVersionCard";

const ref = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};
const saved = () =>
  visibleDraftVersions(
    draftHistory().readDraftVersions(localStorage, isSentMessage),
    scopedThreadKey(ref),
  )
    .map(({ content }) => (content as { prompt: string }).prompt)
    .toSorted();

it("the Discard question closes when the other tab's text changes", async () => {
  const other = await openDraftTab(ref);
  await other.type("Same start");
  await other.save();
  const store = useComposerDraftStore.getState;
  await rs.waitFor(() => expect(store().getComposerDraft(ref)?.prompt).toBe("Same start"));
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
  await expect.element(page.getByRole("alertdialog")).toBeAttached();
  await other.type("New work in the other window");
  await other.save();
  await expect.element(page.getByRole("alertdialog")).not.toBeAttached();
  expect(saved()).toEqual(["Mine", "New work in the other window"]);
});
