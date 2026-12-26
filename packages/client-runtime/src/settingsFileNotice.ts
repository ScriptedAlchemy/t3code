import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig, SettingsRejectedIssue } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { type M, mSource, msg } from "gt-i18n";

/** One machine that rejected its settings file or could not read it. */
export interface SettingsFileNotice {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly issue: SettingsRejectedIssue;
}

/** The rejection hidden on this device, per environment, by its start time. */
export type HiddenSettingsFileNotices = Readonly<Record<string, number>>;

/**
 * Each machine's last word on its file. A dropped connection keeps it, so a reconnect does not
 * repeat the notice; a cached config never holds one.
 */
export function createSettingsFileNoticesAtom(
  serverConfigsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, ServerConfig>>,
) {
  return Atom.make((get): ReadonlyArray<SettingsFileNotice> => {
    const next = [...get(serverConfigsAtom)].flatMap(([environmentId, config]) => {
      const issue = config.issues.find((entry) => entry.kind === "settings.rejected");
      return issue === undefined ? [] : [{ environmentId, label: config.environment.label, issue }];
    });
    const previous = Option.getOrNull(get.self<ReadonlyArray<SettingsFileNotice>>()) ?? [];
    const merged = next.map(
      (notice) =>
        previous.find(
          (other) =>
            other.environmentId === notice.environmentId &&
            other.label === notice.label &&
            other.issue.since === notice.issue.since &&
            other.issue.path === notice.issue.path,
        ) ?? notice,
    );
    // Configs change with every load sample, so an unchanged list keeps its identity.
    return merged.length === previous.length &&
      merged.every((notice, index) => notice === previous[index])
      ? previous
      : merged;
  }).pipe(Atom.withLabel("settings-file-notices"));
}

export const visibleSettingsFileNotices = (
  notices: ReadonlyArray<SettingsFileNotice>,
  hidden: HiddenSettingsFileNotices,
) => notices.filter(({ environmentId, issue }) => hidden[environmentId] !== issue.since);

export const hideSettingsFileNotice = (
  hidden: HiddenSettingsFileNotices,
  { environmentId, issue }: SettingsFileNotice,
): HiddenSettingsFileNotices => ({ ...hidden, [environmentId]: issue.since });

/** Names the machine, the file and the setting at fault. The server never sends the value. */
export function settingsFileNoticeText(
  { label: machine, issue }: SettingsFileNotice,
  resolve: M = mSource,
): { readonly title: string; readonly description: string } {
  const file = issue.path ?? "settings.json";
  const { setting } = issue;
  if (issue.reason === "unreadable") {
    // The machine keeps the last settings it read, so it may not be on defaults.
    return {
      title: resolve(msg`${{ machine }} could not read its settings`),
      description: resolve(
        msg`T3 Code could not read ${{ file }}. On ${{ machine }}, check that the file can be opened. You cannot save settings until then. T3 Code has not changed the file.`,
      ),
    };
  }
  const title = resolve(msg`${{ machine }} is using default settings`);
  if (setting === undefined) {
    return {
      title,
      description: resolve(
        msg`${{ file }} was rejected because it is not a valid JSON object. Fix the file on ${{ machine }}. You cannot save settings until then. T3 Code has not changed the file.`,
      ),
    };
  }
  return {
    title,
    description: resolve(
      msg`${{ file }} was rejected because ${{ setting }} is not valid. Correct that setting on ${{ machine }}. You cannot save settings until then. T3 Code has not changed the file.`,
    ),
  };
}
