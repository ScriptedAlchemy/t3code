import { defineConfig, type Plugin } from "vite-plus";

// `vp build` and `vp dev` would run Vite over templates that no longer name an entry and emit a
// blank app.
function appBuildsWithRsbuildPlugin(): Plugin {
  return {
    name: "t3code:app-builds-with-rsbuild",
    config() {
      throw new Error("apps/web builds with Rsbuild. Run `vp run build` or `vp run dev`.");
    },
  };
}

export default defineConfig({ plugins: [appBuildsWithRsbuildPlugin()] });
