/** The path of an installed release: its inventory digest names the directory. */
export const installedEntry = (plugin: "alpha" | "beta") =>
  `/federation/installed/${(plugin === "alpha" ? "a" : "b").repeat(64)}/web/mf-manifest.json`;
