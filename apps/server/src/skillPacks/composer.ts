import type { ComposerContextRecord } from "@t3tools/contracts/composerContext";
import {
  type OrchestrationV2ConversationMessage,
  parseGoalCommand,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import {
  SKILL_MENTION_PATTERN,
  SKILL_TRAILING_BOUNDARY,
} from "@t3tools/shared/composerInlineTokens";
import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { SCRIPT_PUNCTUATION } from "@t3tools/shared/markdownLinks";
import type { ResolvedModelRole } from "@t3tools/shared/modelRoles";

const PACK_MENTION_PATTERN = new RegExp(
  `(?:^|\\s|${SCRIPT_PUNCTUATION.source})[\\p{Ps}\\p{Pi}"'\`*~]*\\$?([a-z][a-z0-9-]*)(?::[a-z0-9_-]+)*(?:['’]s)?\`*${SKILL_TRAILING_BOUNDARY}`,
  "giu",
);

type ComposerMessage = Pick<
  OrchestrationV2ConversationMessage,
  "createdBy" | "notification" | "delegatedCompletion"
>;

const isUserAuthored = (message: ComposerMessage) =>
  message.createdBy === "user" &&
  message.notification === undefined &&
  message.delegatedCompletion === undefined;

function planPluginSkills(input: {
  readonly text: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
}) {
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

/**
 * The skill packs a user's message asks for, by prefix. No skill names means the message only names
 * the pack, for example "use review principles", which counts while its plugin is running.
 */
export function findSkillPackReferences(
  input: Parameters<typeof planPluginSkills>[0],
  message: ComposerMessage,
  plugins: ReadonlyArray<ServerFeaturePlugin>,
) {
  if (!isUserAuthored(message)) return undefined;
  // The first running plugin owns a prefix, as in the catalog. A stopped one can only say why.
  const owners = new Map<string, ServerFeaturePlugin>();
  for (const plugin of plugins) {
    const prefix = plugin.skillPack?.prefix;
    if (prefix === undefined) continue;
    const owner = owners.get(prefix);
    if (owner === undefined || (plugin.available && !owner.available)) owners.set(prefix, plugin);
  }
  if (owners.size === 0) return undefined;
  const plan = planPluginSkills(input);
  const requested = new Map<string, { plugin: ServerFeaturePlugin; skillNames: string[] }>();
  for (const name of plan?.skillNames ?? []) {
    const prefix = name.slice(0, name.indexOf(":"));
    const plugin = owners.get(prefix);
    if (plugin === undefined) continue;
    const reference = requested.get(prefix) ?? { plugin, skillNames: [] };
    reference.skillNames.push(name);
    requested.set(prefix, reference);
  }
  if (parseGoalCommand(input) === null) {
    for (const match of input.text.matchAll(PACK_MENTION_PATTERN)) {
      const prefix = match[1]!.toLowerCase();
      const plugin = owners.get(prefix);
      if (plugin?.available && !requested.has(prefix))
        requested.set(prefix, { plugin, skillNames: [] });
    }
  }
  return requested.size === 0 ? undefined : { plan, requested };
}

export function formatSkillPackLocator(input: {
  readonly prefix: string;
  readonly packDir: string;
  readonly hasModelRoles: boolean;
}): string {
  const { prefix, packDir, hasModelRoles } = input;
  return [
    `<t3_${prefix}>`,
    `T3 Code's ${prefix} plugin supplies ${prefix}. <${prefix}>: ${packDir}`,
    `List <${prefix}>/skills to find a ${prefix} skill, then read its SKILL.md.${hasModelRoles ? ` Running a workflow with T3's model roles needs $${prefix}:<skill>.` : ""}`,
    `</t3_${prefix}>`,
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
