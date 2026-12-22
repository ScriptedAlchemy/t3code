import type { EnvironmentId, ServerConfig, SettingsRejectedIssue } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { type M, mSource, msg } from "gt-i18n";

import type { EnvironmentPresentation } from "./connection/index.ts";

/** One machine running on default settings because it rejected its settings file. */
export interface SettingsFileNotice {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly issue: SettingsRejectedIssue;
}

/** The rejection hidden on this device, per environment, by its start time. */
export type HiddenSettingsFileNotices = Readonly<Record<string, number>>;

/** Connected machines only: a disconnected one may have accepted its file since. */
export function createSettingsFileNoticesAtom(input: {
  readonly serverConfigsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, ServerConfig>>;
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
}) {
  return Atom.make((get): ReadonlyArray<SettingsFileNotice> => {
    const presentations = get(input.presentationsAtom);
    const next = [...get(input.serverConfigsAtom)].flatMap(([environmentId, config]) => {
      const issue = config.issues.find((entry) => entry.kind === "settings.rejected");
      return issue === undefined ||
        presentations.get(environmentId)?.connection.phase !== "connected"
        ? []
        : [{ environmentId, label: config.environment.label, issue }];
    });
    const previous = Option.getOrNull(get.self<ReadonlyArray<SettingsFileNotice>>());
    return previous !== null &&
      previous.length === next.length &&
      previous.every((notice, index) => {
        const other = next[index]!;
        return (
          notice.environmentId === other.environmentId &&
          notice.label === other.label &&
          notice.issue === other.issue
        );
      })
      ? previous
      : next;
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
  const title = resolve(msg`${{ machine }} is using default settings`);
  if (issue.reason === "unreadable") {
    return {
      title,
      description: resolve(
        msg`T3 Code could not read ${{ file }}. On ${{ machine }}, check that the file can be opened. You cannot save settings until then. T3 Code has not changed the file.`,
      ),
    };
  }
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
