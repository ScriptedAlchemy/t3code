import { NO_ENVIRONMENT_ID } from "@t3tools/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import { admittedRuntimeReleases } from "@t3tools/client-runtime/pluginRuntime/admission";
import type {
  SettingsSectionAction,
  SettingsSectionBody,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  settingsSectionActHandler,
  settingsSectionBodyShows,
  settingsSectionMount,
  settingsSectionViews,
} from "@t3tools/client-runtime/pluginRuntime/settingsSection";
import { newSectionPromptGate } from "@t3tools/client-runtime/pluginRuntime/settingsSectionRules";
import {
  applyOriginalReport,
  builtInDetailsLayout,
  forgetOriginalReport,
  type OriginalReport,
} from "@t3tools/client-runtime/pluginRuntime/threadDetailsRules";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { View } from "react-native";

import { serverEnvironment } from "../../../state/server";
import { PluginRuntimeView } from "../../plugins/PluginRuntimeView";
import { useFeatureBridge } from "../../plugins/useFeatureBridge";
import { usePluginRuntimeContributions } from "../../plugins/usePluginRuntimeContributions";
import { SettingsSection } from "./SettingsSection";
import { SettingsSelectRow } from "./SettingsSelectRow";

/** The environments a section's plugin views admit for `environmentId`. */
function useSectionAdmitted(environmentId: string | null) {
  const id = environmentId ? EnvironmentId.make(environmentId) : NO_ENVIRONMENT_ID;
  const config = useAtomValue(serverEnvironment.configValueAtom(id));
  const views = settingsSectionViews(usePluginRuntimeContributions(id, "view"));
  return environmentId === null
    ? []
    : admittedRuntimeReleases(config, id).filter(({ pluginId }) =>
        views.some((view) => view.pluginId === pluginId),
      );
}

/**
 * A section this app has no control for, which the runtime page draws with web's control: its data
 * as read now, the same read again when an action arrives, and the action itself.
 */
const refuse = async () => false;

export interface SettingsSectionPageBody {
  readonly data: SettingsSectionBody;
  readonly readNow: () => SettingsSectionBody | null;
  readonly perform: (action: SettingsSectionAction) => Promise<boolean>;
  /** Asks the user in this app's own dialog before a sensitive action; absent refuses those. */
  readonly confirm?: (action: SettingsSectionAction) => Promise<boolean>;
}

/**
 * A settings section and its plugin views under web's `sectionId`, bound to the environment or
 * project the screen edits. The section is drawn over the placeholder its page keeps, by the
 * built-in view rules thread details use; with `body`, the page draws it with web's control; with
 * neither, its contributions show alone.
 */
export function SettingsSectionViews(props: {
  readonly sectionId: string;
  readonly environmentId: string | null;
  readonly projectId?: string | null;
  /** The section is a whole screen: the views follow it and nothing composes into it. */
  readonly fill?: boolean;
  readonly body?: SettingsSectionPageBody | null;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const projectId = props.projectId ?? null;
  const environmentId = props.environmentId
    ? EnvironmentId.make(props.environmentId)
    : NO_ENVIRONMENT_ID;
  const admitted = useSectionAdmitted(props.environmentId);
  const owner =
    props.environmentId === null
      ? null
      : { environmentId: props.environmentId, projectId, threadId: null };
  const bridge = useFeatureBridge(owner, admitted);
  // The page's asks wait on one native question at a time; a turned-down ask is not asked again.
  const [gate] = useState(newSectionPromptGate);
  const body = props.body && settingsSectionBodyShows(props.body.data) ? props.body : null;
  const page =
    owner !== null && (admitted.length > 0 || body !== null)
      ? JSON.stringify([props.sectionId, owner, admitted, bridge.context, body !== null])
      : null;
  // A report applies only to the page shown when it lands, not the one it was sent for.
  const currentPage = useRef(page);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports land after renders, so they read the page shown then
  useLayoutEffect(() => {
    currentPage.current = page;
  });
  const [kept, setKept] = useState<OriginalReport | null>(null);
  const [sectionHeight, setSectionHeight] = useState<number>();
  if (page === null) return props.children ?? null;
  const mount = settingsSectionMount({
    app: "mobile",
    environmentId: props.environmentId!,
    projectId,
    sectionId: props.sectionId,
    admitted,
    body: body?.data,
    feature: bridge.context,
  });
  if (body !== null)
    return (
      <PluginRuntimeView
        key={page}
        environmentId={environmentId}
        mount={mount}
        handlers={{
          ...bridge.handlers,
          "settingsSection.act": settingsSectionActHandler(
            body.readNow,
            body.perform,
            body.confirm ?? refuse,
            gate,
          ),
        }}
        sectionBody={body.data}
        label={gt`Plugins`}
        fitContent
      />
    );
  const composes = props.children !== undefined && props.children !== null && !props.fill;
  const drawn = composes ? builtInDetailsLayout(page, kept) : ({ mode: "inline" } as const);
  const section =
    props.children === undefined || props.children === null ? null : (
      <View
        className={props.fill ? "flex-1" : undefined}
        onLayout={(event) => setSectionHeight(Math.ceil(event.nativeEvent.layout.height))}
      >
        {props.children}
      </View>
    );
  return (
    <View className={props.fill ? "flex-1" : undefined}>
      {drawn.mode === "inline" ? section : null}
      <View>
        <PluginRuntimeView
          // A new section, scope, admitted release or grant is a new page.
          key={page}
          environmentId={environmentId}
          mount={mount}
          handlers={bridge.handlers}
          label={gt`Plugins`}
          fitContent
          {...(composes && sectionHeight !== undefined ? { originalHeight: sectionHeight } : {})}
          onOriginal={(placement) =>
            setKept((last) => applyOriginalReport(last, currentPage.current, page, placement))
          }
          onFailed={() => setKept((last) => forgetOriginalReport(last, page))}
        />
        {drawn.mode === "over" ? (
          <View style={{ position: "absolute", top: drawn.top, left: 0, right: 0 }}>{section}</View>
        ) : null}
      </View>
    </View>
  );
}

/** Whether `environmentId` admits any settings section view, reported to the chooser. */
function SectionViewsProbe(props: {
  readonly environmentId: string;
  readonly onChange: (environmentId: string, admits: boolean) => void;
}) {
  const admits = useSectionAdmitted(props.environmentId).length > 0;
  const { environmentId, onChange } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the screen which environments have plugin views to choose between
  useEffect(() => onChange(environmentId, admits), [environmentId, admits, onChange]);
  return null;
}

/**
 * Which one environment's plugin views a screen that edits several environments shows, as web binds
 * a section only to one target. The row to choose appears once more than one of them has views.
 */
export function useSettingsSectionEnvironment(
  candidates: ReadonlyArray<{
    readonly environmentId: string;
    readonly label: string;
    readonly projectId?: string | null;
  }>,
  /** The screen draws a section natively, so every candidate is one to choose, views or not. */
  options?: { readonly drawsNatively?: boolean },
): {
  readonly environmentId: string | null;
  readonly projectId: string | null;
  readonly chooser: ReactNode;
} {
  const gt = useGT();
  const [chosen, setChosen] = useState<string | null>(null);
  const [admitting, setAdmitting] = useState<ReadonlySet<string>>(new Set());
  const [report] = useState(
    () => (environmentId: string, admits: boolean) =>
      setAdmitting((current) => {
        if (current.has(environmentId) === admits) return current;
        const next = new Set(current);
        if (admits) next.add(environmentId);
        else next.delete(environmentId);
        return next;
      }),
  );
  const withViews = options?.drawsNatively
    ? candidates
    : candidates.filter(({ environmentId }) => admitting.has(environmentId));
  const picked =
    candidates.find(({ environmentId }) => environmentId === chosen) ??
    withViews[0] ??
    (candidates.length === 1 ? candidates[0] : undefined);
  return {
    environmentId: picked?.environmentId ?? null,
    projectId: picked?.projectId ?? null,
    chooser:
      candidates.length > 1 ? (
        <>
          {candidates.map(({ environmentId }) => (
            <SectionViewsProbe
              key={environmentId}
              environmentId={environmentId}
              onChange={report}
            />
          ))}
          {withViews.length > 1 && picked ? (
            <SettingsSection>
              <SettingsSelectRow
                wrap
                label={gt`Plugins`}
                value={picked.label}
                actions={withViews.map(({ environmentId, label }) => ({
                  id: environmentId,
                  title: label,
                }))}
                onSelect={setChosen}
              />
            </SettingsSection>
          ) : null}
        </>
      ) : null,
  };
}
