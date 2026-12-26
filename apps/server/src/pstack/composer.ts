import type { ComposerContextRecord } from "@t3tools/contracts/composerContext";
import {
  type OrchestrationV2ConversationMessage,
  parseGoalCommand,
} from "@t3tools/contracts/orchestrationV2";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import type { ResolvedModelRole } from "../provider/modelRoles.ts";

type ComposerMessage = Pick<
  OrchestrationV2ConversationMessage,
  "createdBy" | "notification" | "delegatedCompletion"
>;

const isUserAuthored = (message: ComposerMessage) =>
  message.createdBy === "user" &&
  message.notification === undefined &&
  message.delegatedCompletion === undefined;

export function planPluginSkills(
  input: {
    readonly text: string;
    readonly records: ReadonlyArray<ComposerContextRecord>;
  },
  message: ComposerMessage,
) {
  if (!isUserAuthored(message)) return undefined;
  const mentions = [...input.text.matchAll(SKILL_MENTION_PATTERN)]
    .filter((match) => match[2]?.includes(":"))
    .map((match) => ({
      name: match[2]!,
      start: match.index + (match[1]?.length ?? 0),
      end: match.index + match[0].length,
    }));
  const leading = /^(\s*)\/?([a-z][a-z0-9-]*:[a-zA-Z0-9_-]+(?::[a-zA-Z0-9_-]+)*)(?=\s|$)/.exec(
    input.text,
  );
  if (leading)
    mentions.unshift({
      name: leading[2]!,
      start: leading[1]!.length,
      end: leading[0].length,
    });
  const referenced = new Set(
    collectComposerContextReferences(input.text).map((ref) => ref.contextId),
  );
  const consumed = input.records.filter(
    (record) =>
      record.kind === "skill" &&
      "name" in record &&
      record.name.includes(":") &&
      referenced.has(record.contextId),
  );
  const recordsById = new Map(
    consumed.flatMap((record) =>
      "name" in record ? [[record.contextId, record.name] as const] : [],
    ),
  );
  const skillNames = [
    ...new Set([...mentions.map((mention) => mention.name), ...recordsById.values()]),
  ];
  if (skillNames.length === 0) return undefined;
  return {
    skillNames,
    apply(names: ReadonlySet<string>, expansion: string) {
      let text = input.text;
      for (const mention of mentions.toReversed()) {
        const { name, start, end } = mention;
        if (!names.has(name)) continue;
        text = `${text.slice(0, start)}${name}${text.slice(end)}`;
      }
      const consumedIds = new Map([...recordsById].filter(([, name]) => names.has(name)));
      text = replaceComposerContextReferences(
        text,
        (ref) => consumedIds.get(ref.contextId) ?? text.slice(ref.start, ref.end),
      );
      return {
        text: `${text.trimEnd()}\n\n${expansion}`,
        records: input.records.filter((record) => !consumedIds.has(record.contextId)),
      };
    },
  };
}

/** A user naming pstack without invoking a skill, for example "use pstack principles". */
export function mentionsPstack(
  input: Parameters<typeof planPluginSkills>[0],
  message: ComposerMessage,
) {
  return (
    isUserAuthored(message) && /\bpstack\b/i.test(input.text) && parseGoalCommand(input) === null
  );
}

export function referencesPstack(
  input: Parameters<typeof planPluginSkills>[0],
  message: ComposerMessage,
) {
  return planPluginSkills(input, message) !== undefined || mentionsPstack(input, message);
}

export function formatPstackLocator(packDir: string): string {
  return [
    "<t3_pstack>",
    `T3 Code's pstack plugin supplies pstack. <pstack>: ${packDir}`,
    "Read <pstack>/skills/<name>/SKILL.md for a pstack skill; its principles are the principle-* skills. Running a workflow with T3's model roles needs $pstack:<skill>.",
    "</t3_pstack>",
  ].join("\n");
}

export function formatSkillPackBlock(input: {
  readonly prefix: string;
  readonly skillNames: ReadonlyArray<string>;
  readonly packDir: string;
  readonly roles: ReadonlyArray<ResolvedModelRole>;
}): string {
  const { prefix, skillNames, packDir, roles } = input;
  return [
    `<t3_${prefix}>`,
    `${prefix} skill: ${skillNames.join(", ")}`,
    `<${prefix}>: ${packDir}`,
    ...skillNames.map((name) => `Read <${prefix}>/skills/${name}/SKILL.md and follow it.`),
    ...(roles.length === 0
      ? []
      : [
          "Use each role ID as delegate_task target.role. For a panel, start one task per seat with its 1-based target.seat. For a pool, omit target.seat for a single task and spread simultaneous tasks over its seats.",
          ...roles.flatMap(({ id, role, seats }) => [
            `- ${role.title}: ${id} (${role.kind === "panel" ? `panel, ${seats.length} ${seats.length === 1 ? "seat" : "seats"}` : "pool"})`,
            ...seats.flatMap((seat, index) =>
              seat.kind === "unavailable"
                ? [`  Seat ${index + 1} (${seat.wanted}) is unavailable: ${seat.reason}`]
                : [],
            ),
          ]),
        ]),
    `</t3_${prefix}>`,
  ].join("\n");
}
