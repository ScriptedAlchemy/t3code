// Compatibility for the published .1 pack, which predates the model import hook.
function parseSeat(raw: string) {
  const [target = "", ...tokens] = raw.trim().split(/\s+/);
  if (target === "inherit-parent" || target === "auto") return { kind: "inherit" } as const;
  const slash = target.indexOf("/");
  if (slash <= 0 || slash === target.length - 1) return undefined;
  const instance = target.slice(0, slash);
  const options: Array<{ id: string; value: boolean | string }> = [];
  for (const token of tokens) {
    const equal = token.indexOf("=");
    if (equal <= 0 || equal === token.length - 1) return undefined;
    const value = token.slice(equal + 1);
    options.push({
      id: token.slice(0, equal),
      value: value === "true" ? true : value === "false" ? false : value,
    });
  }
  return {
    kind: "model" as const,
    selection: {
      instanceId: instance,
      model: target.slice(slash + 1),
      ...(options.length === 0 ? {} : { options }),
    },
  };
}

export function parseLegacyModels(text: string, declared: ReadonlySet<string>) {
  const choices: Record<string, ReadonlyArray<NonNullable<ReturnType<typeof parseSeat>>>> = {};
  const preferences: string[] = [];
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const hash = raw.indexOf("#");
    const line = hash < 0 ? raw : raw.slice(0, hash);
    const comment = hash < 0 ? "" : raw.slice(hash + 1).trim();
    if (
      comment &&
      comment !== "pstack model choices for this T3 environment." &&
      comment !== "Pools pick one model per task. Panels run every listed seat."
    ) {
      preferences.push(comment);
    }
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const localId = line
      .slice(0, colon)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-");
    if (!declared.has(localId)) continue;
    const values = line
      .slice(colon + 1)
      .split(",")
      .filter((value) => value.trim() !== "");
    if (values.length === 0) {
      delete choices[localId];
      continue;
    }
    const seats = values.map(parseSeat);
    if (seats.some((seat) => seat === undefined)) {
      return { invalidLine: index + 1 };
    }
    choices[localId] = seats.filter((seat) => seat !== undefined);
  }
  return { choices, preferences: preferences.join("\n") };
}
