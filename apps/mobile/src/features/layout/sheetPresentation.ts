/** Whether a sheet route with this Android choice is a pushed card on `os` rather than presented
 * over the workspace. `sheetRoute` and the screens that open pages from a sheet both ask this. */
export function sheetIsCard(os: string, android: "sheet" | "card" | "fullScreen" | undefined) {
  return os === "android" && android === "card";
}
