// tla/build-order.tla.ts model-checks this function, so this file imports nothing at runtime.

export type BuildTarget = "web" | "server" | "desktop" | "docs" | "marketing";

/** The build whose output each build copies into its own, so it has to finish first. */
export const buildsFirst = (target: BuildTarget): BuildTarget | undefined => {
  const producers: Partial<Record<BuildTarget, BuildTarget>> = {
    server: "web",
    desktop: "server",
    marketing: "docs",
  };
  return producers[target];
};
