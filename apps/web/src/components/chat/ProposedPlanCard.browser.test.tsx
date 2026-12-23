import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, rs } from "@rstest/core";

import { render } from "../../../test/render";
import { ProposedPlanCard } from "./ProposedPlanCard";
import * as actualStateSession from "~/state/session" with { rstest: "importActual" };

const writeFile = rs.hoisted(() =>
  rs.fn<(request: unknown) => Promise<{ _tag: "Success"; value: { relativePath: string } }>>(),
);

rs.mock(import("~/state/session"), () => ({
  ...actualStateSession,
  readEnvironmentScope: (() => true) as never,
  useEnvironmentScope: (() => true) as never,
}));
rs.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: (() => writeFile) as never,
}));

it("collapses a long plan whose lines end in bare carriage returns", async () => {
  const plan = ["# Plan", ...Array.from({ length: 21 }, (_, i) => `- Step ${i + 1}`)].join("\r");

  await using screen = await render(
    <ProposedPlanCard
      planMarkdown={plan}
      environmentId={EnvironmentId.make("environment-local")}
      cwd="/workspace"
      workspaceRoot="/workspace"
    />,
  );

  await expect.element(screen.getByRole("button", { name: "Expand plan" })).toBeVisible();
  await expect.element(screen.getByText("Step 21")).not.toBeAttached();
  await screen.getByRole("button", { name: "Expand plan" }).click();
  await expect.element(screen.getByText("Step 21")).toBeVisible();
});

it("lays out a right-to-left plan title from the right so truncation keeps its opening words", async () => {
  await using screen = await render(
    <ProposedPlanCard
      planMarkdown={"# خطة ترحيل قاعدة البيانات إلى الإصدار الجديد\n\n- الخطوة الأولى"}
      environmentId={EnvironmentId.make("environment-local")}
      cwd="/workspace"
      workspaceRoot="/workspace"
    />,
  );

  await expect.element(screen.getByRole("heading", { level: 3 })).toHaveAttribute("dir", "rtl");
});
