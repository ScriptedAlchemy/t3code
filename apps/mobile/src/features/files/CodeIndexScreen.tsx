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
import { StackActions, type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { useMessages } from "gt-react-native";
import { Keyboard } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { projectCode } from "../../state/projectCode";
import { formatEnvironmentQueryError as formatQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { fileRoutePathSegments } from "./filePath";

const idle = Atom.make(AsyncResult.initial<never, never>(false));

export function CodeIndexScreen({ route }: StaticScreenProps<CodeIndexRoute>) {
  const params = route.params;
  const m = useMessages();
  const { environmentId, symbol } = params;
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    supportsCodeIndex,
  );
  const allowed = useAtomValue(projectCode.query.permissionAtom(environmentId));
  const title = symbol?.name ?? m(labels.title);
  return (
    <SettingsScreen title={title}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-5 px-5 pt-4 pb-10"
        className="flex-1"
      >
        {supported && allowed ? (
          <Browser params={params} />
        ) : (
          <AppText>{m(labels.unavailable)}</AppText>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function Browser({ params }: { readonly params: CodeIndexRoute }) {
  const m = useMessages();
  const navigation = useNavigation();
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
    Keyboard.dismiss();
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
          <ListSection>
            <ListRow
              label={m(labels.open)}
              description={`${symbol.path}:${symbol.startLine}`}
              icon="doc.text"
              onPress={() =>
                navigation.navigate("ThreadFile", {
                  environmentId,
                  threadId,
                  path: fileRoutePathSegments(symbol.path),
                  line: String(symbol.startLine),
                })
              }
            />
          </ListSection>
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
          <ListSection separated footer={m(labels.hint)}>
            <ListInputRow
              keyboard="verbatim"
              accessibilityLabel={m(labels[mode])}
              value={text}
              placeholder={m(labels[mode])}
              onChangeText={change}
              onSubmit={submit}
            />
            <ListActionRow
              label={m(labels.submit)}
              icon="magnifyingglass"
              disabled={!lookup}
              loading={result.waiting}
              onPress={submit}
            />
          </ListSection>
        </>
      )}
      {query && (
        <ListSection separated problem={problem} footer={data?.note ?? ""}>
          {data?.symbols.map((next) => (
            <ListRow
              key={next.id}
              label={next.name}
              description={`${next.path}:${next.startLine}`}
              detail={next.kind}
              onPress={() =>
                navigation.dispatch(StackActions.push("CodeIndex", { ...params, symbol: next }))
              }
            />
          ))}
          {symbol && result.waiting && <ListRowLayout label={m(labels.loading)} />}
        </ListSection>
      )}
      <ListSection
        separated
        title={summary?.badge.label ?? m(labels.title)}
        footer={footer}
        problem={
          !problem && AsyncResult.isFailure(status) ? formatQueryError(status.cause, m) : undefined
        }
      >
        {summary?.metrics.map((metric) => (
          <ListRowLayout key={metric.label} label={metric.label} detail={metric.value} />
        ))}
        {!symbol &&
          summary?.changedPaths.map((path) => (
            <ListRow
              key={path}
              label={path}
              icon="doc.text"
              onPress={() => setSearch(codeIndexSearch("symbols", path, true))}
            />
          ))}
        <ListActionRow
          label={m(labels.refresh)}
          icon="arrow.clockwise"
          loading={status.waiting || (!!symbol && result.waiting)}
          onPress={() => {
            if (symbol) retry();
            refresh();
          }}
        />
      </ListSection>
    </>
  );
}
