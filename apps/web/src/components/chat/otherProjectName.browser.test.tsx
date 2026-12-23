import { expect, it } from "@rstest/core";

import "~/index.css";
import { render } from "../../../test/render";
import { TitleWithProject } from "./otherProjectName";
import { within } from "@testing-library/dom";

const path = "Read-only · src/main.ts";
const arabic = "مشروع التوثيق الداخلي ".repeat(12).trim();

it.for([
  ["stacked", "A project with a very long name ".repeat(8).trim(), "ltr"],
  ["stacked", arabic, "rtl"],
  ["inline", arabic, "rtl"],
] as const)("keeps a %s title readable beside a long project name", async ([layout, name, dir]) => {
  const screen = await render(
    <h2 style={{ width: 300 }}>
      <TitleWithProject title={path} project={name} stacked={layout === "stacked"} />
    </h2>,
  );
  const title = within(screen.container).getByText(path, { exact: false });
  const project = within(screen.container).getByText(name, { exact: false });
  // The whole path fits on its own line; on one line it keeps half of the width.
  if (layout === "stacked") expect(title.scrollWidth).toBe(title.clientWidth);
  else expect(title.clientWidth).toBeGreaterThanOrEqual(145);
  // Only the end of the name is cut off, which is its left edge when it reads right to left.
  expect(project.scrollWidth).toBeGreaterThan(project.clientWidth);
  expect(getComputedStyle(project)).toMatchObject({ direction: dir, textOverflow: "ellipsis" });
});
