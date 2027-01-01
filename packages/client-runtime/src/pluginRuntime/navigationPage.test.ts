import { describe, expect, it } from "@rstest/core";

import { createPluginRuntimeClient } from "./client.ts";
import { createPluginRuntimeHost } from "./host.ts";
import {
  navigationPageHandlers,
  navigationPageId,
  navigationPageMount,
  navigationPagePath,
  navigationPageRouteParams,
  navigationPageTarget,
  type NavigationPageTarget,
} from "./navigationPage.ts";
import { pluginRuntimeDelivery, type NavigationPageMount } from "./protocol.ts";

const squad = navigationPageMount({
  contributionId: "tracedecay/workspace/squad",
  scope: { environmentId: "env", projectId: "p", threadId: "t" },
  resultKey: "agent:1",
})!;

/** A real runtime client on a real host, as the WebView connects them. */
function connect(
  mount: NavigationPageMount,
  open: (target: NavigationPageTarget) => boolean,
  isShown?: () => boolean,
) {
  let client: ReturnType<typeof createPluginRuntimeClient>;
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () => navigationPageHandlers({ mount, open, ...(isShown ? { isShown } : {}) }),
    send: (message) => {
      const script = pluginRuntimeDelivery(message);
      client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
    },
    onState: () => {},
  });
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  return { client, host };
}

describe("navigation page runtime", () => {
  it("mounts a page in its scope", () => {
    const { client } = connect(squad, () => true);
    const mounted: unknown[] = [];
    client.onMount(({ mount }) => mounted.push(mount));
    client.post({ _tag: "ready" });
    expect(mounted).toEqual([
      {
        surface: "navigation.page",
        contributionId: "tracedecay/workspace/squad",
        scope: { environmentId: "env", projectId: "p", threadId: "t" },
        resultKey: "agent:1",
      },
    ]);
  });

  it("opens its own plugin's pages in the same scope, without the result key", async () => {
    const opened: NavigationPageTarget[] = [];
    const { client } = connect(squad, (target) => (opened.push(target), true));
    expect(await client.request("page.open", { pageId: "tracedecay/workspace/decisions" })).toBe(
      true,
    );
    expect(opened).toEqual([
      {
        pluginId: "tracedecay/workspace",
        pageId: "decisions",
        scope: { environmentId: "env", projectId: "p", threadId: "t" },
      },
    ]);
  });

  it("opens no page once it is no longer the screen shown", async () => {
    const opened: unknown[] = [];
    const { client } = connect(
      squad,
      (target) => (opened.push(target), true),
      () => false,
    );
    expect(await client.request("page.open", { pageId: "tracedecay/workspace/decisions" })).toBe(
      false,
    );
    expect(opened).toEqual([]);
  });

  it("refuses another plugin's pages and every code view method", async () => {
    const opened: unknown[] = [];
    const { client } = connect(squad, (target) => (opened.push(target), true));
    for (const pageId of ["t3/other/page", "tracedecay/workspace/a/b", "tracedecay/workspacex/p"])
      expect(await client.request("page.open", { pageId })).toEqual({
        ok: false,
        code: "forbidden",
      });
    expect(await client.request("pullRequest.readRevisionFile", { path: "a" })).toEqual({
      ok: false,
      code: "forbidden",
    });
    expect(await client.request("projectCode.query", { input: {} })).toEqual({
      ok: false,
      code: "forbidden",
    });
    expect(opened).toEqual([]);
  });

  it("answers false when the client does not serve the sibling page", async () => {
    const { client } = connect(squad, () => false);
    expect(await client.request("page.open", { pageId: "tracedecay/workspace/gone" })).toBe(false);
  });

  it("round-trips a target through route params and its deep link", () => {
    const target = navigationPageTarget({
      pluginId: "tracedecay/workspace",
      pageId: "squad",
      environmentId: "env",
      projectId: "p",
      threadId: "t",
      resultKey: "agent:1",
    })!;
    const path = navigationPagePath(target);
    expect(path).toBe(
      "/extensions/tracedecay%2Fworkspace/squad?environmentId=env&projectId=p&threadId=t&resultKey=agent%3A1",
    );
    const url = new URL(path, "t3code://x");
    const [, , pluginId, pageId] = url.pathname.split("/").map(decodeURIComponent);
    expect(
      navigationPageTarget({ pluginId, pageId, ...Object.fromEntries(url.searchParams) }),
    ).toEqual(target);
    expect(navigationPageTarget(navigationPageRouteParams(target))).toEqual(target);
  });

  it("rejects targets a runtime page cannot open", () => {
    expect(navigationPageTarget({ pluginId: "a/b", pageId: "c" })).toBeNull();
    expect(navigationPageTarget({ pluginId: "a/b", pageId: "c/d", environmentId: "e" })).toBeNull();
    expect(
      navigationPageTarget({ pluginId: "a/b", pageId: "c", environmentId: "e", resultKey: "k" }),
    ).toEqual({ pluginId: "a/b", pageId: "c", scope: { environmentId: "e" } });
    expect(
      navigationPageTarget({
        pluginId: "a/b",
        pageId: "c",
        environmentId: "e",
        projectId: "p",
        resultKey: "-bad",
      }),
    ).toBeNull();
    expect(navigationPageId("a/b/c")).toEqual({ pluginId: "a/b", pageId: "c" });
    expect(navigationPageId("abc")).toBeNull();
    expect(navigationPageId("a/")).toBeNull();
  });
});
