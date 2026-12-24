import { readAloudText } from "@t3tools/shared/read-aloud";
import { expect, it, rs } from "@rstest/core";

const settings = rs.hoisted(() => ({ mathRenderingEnabled: true }));
rs.mock("../hooks/useSettings", () => ({ getClientSettings: () => settings }));

import { prepareReadAloudMath } from "./readAloudMath";

it("reads rendered formulas the way screen readers say them, and TeX when math shows as text", async () => {
  const markdown =
    "The loss is $x^2 + y^2$ over $n$ samples.\n\n$$\n\\frac{a}{b}\n$$\n\nPrices stay $5 and $10.";
  const request = rs.spyOn(XMLHttpRequest.prototype, "open");
  const speakMath = await prepareReadAloudMath(markdown);
  // The bundled rules must win over the engine's CDN download.
  expect(request).not.toHaveBeenCalled();
  expect(readAloudText(markdown, true, { math: speakMath })).toBe(
    "The loss is x squared plus y squared over n samples.\na over b.\nPrices stay $5 and $10.",
  );

  settings.mathRenderingEnabled = false;
  expect(await prepareReadAloudMath(markdown)).toBeUndefined();
  expect(readAloudText(markdown, true)).toContain("$x^2 + y^2$");
});
