import { useAtomValue, useAtomRefresh } from "@effect/atom-react";
import {
  codeIndexControls,
  codeIndexLabels as labels,
  codeIndexSearch,
  codeIndexRelations,
  codeIndexRequest,
  codeIndexResults,
  codeIndexSummary,
  supportsCodeIndex,
  type CodeIndexDirection,
  type CodeIndexRoute,
} from "@t3tools/client-runtime/projectCode";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { formatQueryError } from "../../state/forge.ts";
import { projectCode } from "../../state/projectCode.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection, GroupedRow } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { dismissKeyboard } from "../../ui/uikit.ts";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { ActionRow, FieldRow, Note, SettingsPage } from "../settings/controls.tsx";

const idle = Atom.make(AsyncResult.initial<never, never>(false));

export function CodeIndexScreen() {
  const params = useRoute().params as DetailRoutes["CodeIndex"];
  const m = useMessages();
  const { environmentId, symbol } = params;
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    supportsCodeIndex,
  );
  const allowed = useAtomValue(projectCode.query.permissionAtom(environmentId));
  const title = symbol?.name ?? m(labels.title);
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar itemStyle="standard" title={{ text: title }} />
      <SettingsPage>
        {supported && allowed ? <Browser params={params} /> : <Note>{m(labels.unavailable)}</Note>}
      </SettingsPage>
    </View>
  );
}

function Browser({ params }: { readonly params: CodeIndexRoute }) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { environmentId, threadId, symbol } = params;
  const [{ mode, text, lookup, submitted }, setSearch] = useState(codeIndexSearch);
  const [direction, setDirection] = useState<CodeIndexDirection>("callers");
  const controls = codeIndexControls(m);
  const query = symbol ? codeIndexRelations(symbol, direction) : submitted;
  const atom = query ? projectCode.query(codeIndexRequest(params, query)) : idle;
  const result = useAtomValue(atom);
  const retry = useAtomRefresh(atom);
  const freshness = projectCode.freshness(codeIndexRequest(params, { operation: "freshness" }));
  const status = useAtomValue(freshness);
  const refresh = useAtomRefresh(freshness);
  const data = AsyncResult.isSuccess(result) ? codeIndexResults(result.value, m) : null;
  const summary = AsyncResult.isSuccess(status) ? codeIndexSummary(status.value, m) : null;
  const problem = AsyncResult.isFailure(result) ? formatQueryError(result.cause, m) : undefined;
  const submit = () => {
    if (!lookup || result.waiting) return;
    dismissKeyboard();
    if (submitted) retry();
    else setSearch(codeIndexSearch(mode, text, true));
  };
  const change = (value: string) => setSearch(codeIndexSearch(mode, value));
  const footer = summary
    ? [summary.commit, summary.languages, summary.badge.detail].filter(Boolean).join(" · ")
    : "";
  return (
    <>
      {symbol ? (
        <>
          <GroupedSection>
            <GroupedRow
              title={m(labels.open)}
              subtitle={`${symbol.path}:${symbol.startLine}`}
              icon="doc.text"
              chevron
              onPress={() =>
                navigation.push("ThreadFile", {
                  environmentId,
                  threadId,
                  path: symbol.path,
                  line: symbol.startLine,
                })
              }
            />
          </GroupedSection>
          <SegmentedControl
            minTargetHeight={44}
            options={controls.directions}
            selected={direction}
            onSelect={setDirection}
          />
        </>
      ) : (
        <>
          <SegmentedControl
            minTargetHeight={44}
            options={controls.modes}
            selected={mode}
            onSelect={(next) => setSearch(codeIndexSearch(next))}
          />
          <GroupedSection separated footer={m(labels.hint)}>
            <FieldRow
              key={submitted?.operation === "symbols" ? submitted.filePath : mode}
              verbatim
              defaultValue={text}
              placeholder={m(labels[mode])}
              onChange={change}
            />
            <ActionRow
              title={m(labels.submit)}
              icon="magnifyingglass"
              disabled={!lookup}
              busy={result.waiting}
              onPress={submit}
            />
          </GroupedSection>
        </>
      )}
      {query && (
        <GroupedSection separated problem={problem} footer={data?.note ?? ""}>
          {data?.symbols.map((next) => (
            <GroupedRow
              key={next.id}
              title={next.name}
              subtitle={`${next.path}:${next.startLine}`}
              detail={next.kind}
              chevron
              onPress={() => navigation.push("CodeIndex", { ...params, symbol: next })}
            />
          ))}
          {symbol && result.waiting && <GroupedRow title={m(labels.loading)} />}
        </GroupedSection>
      )}
      <GroupedSection
        separated
        title={summary?.badge.label ?? m(labels.title)}
        footer={footer}
        problem={
          !problem && AsyncResult.isFailure(status) ? formatQueryError(status.cause, m) : undefined
        }
      >
        {summary?.metrics.map((metric) => (
          <GroupedRow key={metric.label} title={metric.label} detail={metric.value} />
        ))}
        {!symbol &&
          summary?.changedPaths.map((path) => (
            <GroupedRow
              key={path}
              title={path}
              icon="doc.text"
              chevron
              onPress={() => setSearch(codeIndexSearch("symbols", path, true))}
            />
          ))}
        <ActionRow
          title={m(labels.refresh)}
          icon="arrow.clockwise"
          busy={status.waiting || (!!symbol && result.waiting)}
          onPress={() => {
            if (symbol) retry();
            refresh();
          }}
        />
      </GroupedSection>
    </>
  );
}
