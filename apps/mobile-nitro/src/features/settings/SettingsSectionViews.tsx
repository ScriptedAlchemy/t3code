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
import { msg } from "gt-i18n";
import { View, type ViewRef } from "nitro-ui-renderer";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { PluginRuntimeView } from "../plugins/PluginRuntimeView.tsx";
import { useFeatureBridge } from "../plugins/useFeatureBridge.ts";
import { usePluginRuntimeContributions } from "../plugins/usePluginRuntimeContributions.ts";
import { measureOnNextFrame } from "../thread/measureOnNextFrame.ts";
import { SelectRow } from "./PluginSelectRow.tsx";

/** The releases a section's plugin views admit for `environmentId`. */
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

/** apps/mobile's SettingsSectionPageBody: a section the runtime page draws with web's control. */
const refuse = async () => false;

export interface SettingsSectionPageBody {
  readonly data: SettingsSectionBody;
  readonly readNow: () => SettingsSectionBody | null;
  readonly perform: (action: SettingsSectionAction) => Promise<boolean>;
  /** Asks the user in this app's own dialog before a sensitive action; absent refuses those. */
  readonly confirm?: (action: SettingsSectionAction) => Promise<boolean>;
}

/**
 * apps/mobile's SettingsSectionViews: a settings section and its plugin views by web's section id,
 * the section drawn over its page's placeholder by the built-in view rules thread details use, or
 * with `body` drawn by the page with web's control.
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
  const m = useMessages();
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
  useLayoutEffect(() => {
    currentPage.current = page;
  });
  const [kept, setKept] = useState<OriginalReport | null>(null);
  // Nitro views report no layout events, so the section is measured on the frame after each render.
  const sectionView = useRef<ViewRef | null>(null);
  const [sectionHeight, setSectionHeight] = useState<number>();
  useLayoutEffect(() =>
    measureOnNextFrame(() => sectionView.current?.getFrame().height, setSectionHeight),
  );
  if (page === null) return props.children ?? null;
  const mount = settingsSectionMount({
    app: "nitro",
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
        label={m(msg("Plugins"))}
        fitContent
      />
    );
  const composes = props.children !== undefined && props.children !== null && !props.fill;
  const drawn = composes ? builtInDetailsLayout(page, kept) : ({ mode: "inline" } as const);
  const section =
    props.children === undefined || props.children === null ? null : (
      <View
        ref={(view) => {
          sectionView.current = view;
        }}
        layout={props.fill ? { flex: 1 } : {}}
      >
        {props.children}
      </View>
    );
  return (
    <View layout={props.fill ? { flex: 1 } : {}}>
      {drawn.mode === "inline" ? section : null}
      <View>
        <PluginRuntimeView
          // A new section, scope, admitted release or grant is a new page.
          key={page}
          environmentId={environmentId}
          mount={mount}
          handlers={bridge.handlers}
          label={m(msg("Plugins"))}
          fitContent
          {...(composes && sectionHeight !== undefined ? { originalHeight: sectionHeight } : {})}
          onOriginal={(placement) =>
            setKept((last) => applyOriginalReport(last, currentPage.current, page, placement))
          }
          onFailed={() => setKept((last) => forgetOriginalReport(last, page))}
        />
        {drawn.mode === "over" ? (
          <View layout={{ position: "absolute", top: drawn.top, left: 0, right: 0 }}>
            {section}
          </View>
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
  useEffect(() => onChange(environmentId, admits), [environmentId, admits, onChange]);
  return null;
}

/**
 * apps/mobile's useSettingsSectionEnvironment: the one environment whose plugin views a screen that
 * edits several shows, with a row to choose once more than one of them has views.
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
  const m = useMessages();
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
            <GroupedSection key="plugin-environment">
              <SelectRow
                label={m(msg("Plugins"))}
                selected={picked.environmentId}
                options={withViews.map(({ environmentId, label }) => ({
                  value: environmentId,
                  label,
                }))}
                onSelect={setChosen}
              />
            </GroupedSection>
          ) : null}
        </>
      ) : null,
  };
}
