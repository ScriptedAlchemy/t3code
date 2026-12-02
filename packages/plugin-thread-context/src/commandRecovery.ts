interface Attempt {
  readonly commandId: string;
  readonly recovering: boolean;
}

export function createCommandRecovery(createId: () => string) {
  const outstanding = new Map<string, string>();
  return {
    has: (key: string) => outstanding.has(key),
    begin: (key: string): Attempt | null => {
      const previous = outstanding.get(key);
      if (previous === undefined && outstanding.size >= 128) return null;
      const attempt = { commandId: previous ?? createId(), recovering: previous !== undefined };
      outstanding.set(key, attempt.commandId);
      return attempt;
    },
    settle: (
      key: string,
      attempt: Attempt,
      result: { readonly ok: true } | { readonly ok: false; readonly uncertain: boolean },
    ) => {
      if (
        outstanding.get(key) === attempt.commandId &&
        (result.ok || (!attempt.recovering && !result.uncertain))
      ) {
        outstanding.delete(key);
      }
    },
  };
}
