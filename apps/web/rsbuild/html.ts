// @effect-diagnostics nodeBuiltinImport:off -- Rsbuild loads the host configuration before an Effect runtime exists.
import * as NodeFS from "node:fs";

import type { RsbuildPlugin } from "@rsbuild/core";

import { formatAppDisplayName, resolveWebAppStageLabel } from "../src/branding.logic";
import { hostedAppChannel } from "./publicEnv";

function shipsFeaturePlugins() {
  const path = new URL("../../server/src/plugins/registry.json", import.meta.url);
  if (!NodeFS.existsSync(path)) return false;
  const registry = JSON.parse(NodeFS.readFileSync(path, "utf8"));
  return registry?.format === 1 && Array.isArray(registry.plugins) && registry.plugins.length > 0;
}

// Stamps index.html's title with the name branding.ts resolves once the app
// loads, so a tab opens on the right channel instead of flashing another's.
// Desktop swaps in its injected branding from an inline script in index.html.
export function pluginHtml(): RsbuildPlugin {
  return {
    name: "t3code:html",
    setup(api) {
      const shipsPlugins = shipsFeaturePlugins();
      // Rsbuild injects public/favicon.ico and has no switch for it; the templates own their icons.
      api.modifyHTMLTags(({ headTags, bodyTags }, { filename }) => {
        const tags = headTags.filter(
          (tag) =>
            tag.tag !== "link" || tag.attrs?.rel !== "icon" || tag.attrs?.href !== "/favicon.ico",
        );
        if (
          filename === "index.html" &&
          (shipsPlugins ||
            (api.context.action === "dev" && process.env.T3CODE_PLUGIN_REGISTRY?.trim()))
        ) {
          tags.push({
            tag: "link",
            attrs: { rel: "t3-feature-plugins", href: "/api/plugin-registry/web.json" },
          });
        }
        return { headTags: tags, bodyTags };
      });
      api.modifyHTML((html, { environment, filename }) => {
        if (filename !== "index.html") return html;
        const title = formatAppDisplayName({
          baseName: "T3 Code",
          stageLabel: resolveWebAppStageLabel({
            hostedAppChannel,
            development: environment.config.mode !== "production",
          }),
        });
        return html.replace(/<title>[^<]*<\/title>/, `<title>${title}</title>`);
      });
    },
  };
}
