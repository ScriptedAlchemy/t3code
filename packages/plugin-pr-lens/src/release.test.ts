import { expect, it } from "vite-plus/test";

import { prLensIdentity } from "./identity.ts";
import { prLensRelease } from "./release.ts";

it("declares the public PR Lens release for the host selection", () => {
  const release = prLensRelease();
  expect(release).toMatchObject({
    format: 1,
    ...prLensIdentity,
    contributions: [{ localId: "diagrams", kind: "pull-request.code-view", label: "PR Lens" }],
    artifacts: { web: { entry: "/federation/pr-lens/mf-manifest.json", expose: "./ui" } },
  });
  expect(prLensRelease("https://example.test/pr-lens/mf-manifest.json").artifacts.web.entry).toBe(
    "https://example.test/pr-lens/mf-manifest.json",
  );
});
