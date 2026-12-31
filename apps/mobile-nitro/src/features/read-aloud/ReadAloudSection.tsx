import { useAtomValue } from "@effect/atom-react";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  cancelSpeechSynthesisModelDownload,
  downloadSpeechSynthesisModel,
  getCloudSpeechKeys,
  getSpeechSynthesisModels,
  isSpeechModelBusyError,
  removeSpeechSynthesisModel,
  speechModelDownloadErrorDetail,
} from "@t3tools/client-runtime/voice-input";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  CloudSpeechSynthesisProvider,
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  READ_ALOUD_LABELS,
  READ_ALOUD_SPEEDS,
  speechSpeedAppliedByProvider,
  type ReadAloudSettings,
  type SpeechSynthesisCatalog,
} from "@t3tools/contracts/readAloud";
import { CLOUD_SPEECH_PROVIDER_NAMES, type CloudSpeechKeys } from "@t3tools/contracts/speech";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { useEffect, useState, useSyncExternalStore } from "react";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { readPreferences, savePreferences } from "../../state/preferences.ts";
import { environmentSession, useEnvironmentScope } from "../../state/server.ts";
import { runSpeech } from "../../state/voice.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { chooseOption, confirmAlert } from "../../ui/uikit.ts";
import { Note, ToggleRow } from "../settings/controls.tsx";
import { SettingsSectionViews } from "../settings/SettingsSectionViews.tsx";
import { playerSetsRate, readAloudController } from "./playback.ts";
import { useReadAloudSettings } from "./ReadAloudButton.tsx";
import {
  type SystemSpeechVoice,
  systemSpeechAvailable,
  systemSpeechVoices,
} from "./systemSpeech.ts";

const noConnection = Atom.make(Option.none<PreparedConnection>());

type Catalog = {
  readonly key: string;
  readonly version: number;
  readonly catalog: SpeechSynthesisCatalog;
  readonly failed: boolean;
  /** Which hosted providers have a key on the environment, for a hosted provider. */
  readonly keys: CloudSpeechKeys | null;
};

/** A choice of where speech is made, in the order the provider picker lists them. */
type Source =
  | { readonly provider: "off" }
  | { readonly provider: "system" }
  | { readonly provider: "local"; readonly environmentId: EnvironmentId; readonly label: string }
  | {
      readonly provider: CloudSpeechSynthesisProvider;
      readonly environmentId: EnvironmentId;
      readonly label: string;
    };

/**
 * apps/mobile's ReadAloudSection on Nitro's Voice page: where replies are read aloud from, with
 * which model, voice and speed, and a preview. System voices show only where this build and device
 * have a speech engine. Keys for hosted providers are shared with dictation and set under Cloud.
 */
export function ReadAloudSection(props: {
  /** Whose plugin views the section shows while read aloud uses no environment. */
  readonly viewsEnvironmentId: string | null;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const speedFormat = new Intl.NumberFormat(useFormattingLocale());
  const settings = useReadAloudSettings();
  const environments = [...useAtomValue(environmentPresentations.presentationsAtom)].map(
    ([environmentId, { entry }]) => ({ environmentId, label: entry.target.label }),
  );
  const prepared = Option.getOrNull(
    useAtomValue(
      settings.environmentId === null
        ? noConnection
        : environmentSession.preparedConnectionValueAtom(settings.environmentId),
    ),
  );
  const canManage = useEnvironmentScope(settings.environmentId, AuthSettingsWriteScope);
  const state = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  const [systemAvailable, setSystemAvailable] = useState(false);
  const [systemVoices, setSystemVoices] = useState<ReadonlyArray<SystemSpeechVoice>>([]);
  const [catalogVersion, setCatalogVersion] = useState(0);
  const catalogKey = JSON.stringify([settings.environmentId, settings.provider]);
  const [catalogState, setCatalogState] = useState<Catalog>({
    key: "",
    version: -1,
    catalog: EMPTY_SPEECH_SYNTHESIS_CATALOG,
    failed: false,
    keys: null,
  });
  const [error, setError] = useState("");
  const [installing, setInstalling] = useState<string | null>(null);

  // Asks the device once whether it has a speech engine, and its voices.
  useEffect(() => {
    let mounted = true;
    void systemSpeechAvailable().then(async (available) => {
      if (!mounted) return;
      setSystemAvailable(available);
      if (!available) return;
      const voices = await systemSpeechVoices();
      if (mounted) setSystemVoices(voices);
    });
    return () => {
      mounted = false;
    };
  }, []);
  // The preview belongs to this page, so leaving it stops the sample.
  useEffect(
    () => () => {
      if (readAloudController.getSnapshot().id === "preview") readAloudController.stop();
    },
    [],
  );
  // Loads the environment's models, and its keys for a hosted provider, when the source changes.
  useEffect(() => {
    if (!prepared || settings.provider === "system" || settings.provider === "off") return;
    const abort = new AbortController();
    const keys =
      settings.provider === "local"
        ? null
        : runSpeech(getCloudSpeechKeys(prepared), abort.signal).catch(() => null);
    void Promise.all([
      runSpeech(getSpeechSynthesisModels(prepared, settings.provider), abort.signal),
      keys,
    ]).then(
      ([catalog, keys]) => {
        if (!abort.signal.aborted)
          setCatalogState({
            key: catalogKey,
            version: catalogVersion,
            catalog,
            failed: false,
            keys,
          });
      },
      () => {
        if (!abort.signal.aborted)
          setCatalogState({
            key: catalogKey,
            version: catalogVersion,
            catalog: EMPTY_SPEECH_SYNTHESIS_CATALOG,
            failed: true,
            keys: null,
          });
      },
    );
    return () => abort.abort();
  }, [prepared, settings.provider, catalogKey, catalogVersion]);

  const catalog =
    catalogState.key === catalogKey ? catalogState.catalog : EMPTY_SPEECH_SYNTHESIS_CATALOG;
  const catalogError =
    catalogState.key === catalogKey && catalogState.version === catalogVersion
      ? catalogState.failed
        ? m(
            msg(
              "Could not load speech models. Check the environment connection and speech server setup.",
            ),
          )
        : (catalog.error ?? "")
      : "";
  const model = settings.model || catalog.defaultModel;
  const selectedModel = catalog.models.find((entry) => entry.id === model);
  const install = settings.provider === "local" ? selectedModel?.install : undefined;
  const installKey = JSON.stringify([settings.environmentId, selectedModel?.id]);
  const downloading =
    installing === installKey || install?.state === "downloading" || install?.state === "verifying";
  const refreshing = catalogState.version !== catalogVersion;
  // Follows the environment's download progress while it runs.
  useEffect(() => {
    if (!downloading || refreshing) return;
    const timer = setTimeout(() => setCatalogVersion((value) => value + 1), 1_000);
    return () => clearTimeout(timer);
  }, [downloading, refreshing]);

  const environmentLabel = (id: EnvironmentId | null) =>
    environments.find((entry) => entry.environmentId === id)?.label;
  const providerEnvironment = environmentLabel(settings.environmentId);
  // Speed applies where the provider makes speech at it or the player can change rate; a build
  // whose player cannot plays the rest at 1×.
  const speedApplies =
    settings.provider === "system" ||
    playerSetsRate() ||
    (catalog.models.length > 0 && speechSpeedAppliedByProvider(catalog, model));
  const keyProvider = catalogState.key === catalogKey ? catalog.apiKeyProvider : null;
  const keyMissing = keyProvider !== null && catalogState.keys?.[keyProvider] === false;
  const previewing = state.id === "preview" && state.status !== "error";
  const previewError = state.id === "preview" ? state.error : undefined;

  const change = (patch: Partial<ReadAloudSettings>) => {
    readAloudController.stop();
    const next = { ...readPreferences().readAloud, ...patch };
    if (next.provider !== settings.provider || next.environmentId !== settings.environmentId)
      setError("");
    void savePreferences({ readAloud: next });
  };

  const sources: ReadonlyArray<Source> = [
    { provider: "off" },
    ...(systemAvailable ? [{ provider: "system" } as const] : []),
    ...environments.flatMap(({ environmentId, label }) => [
      { provider: "local" as const, environmentId, label },
      ...CloudSpeechSynthesisProvider.literals.map((provider) => ({
        provider,
        environmentId,
        label,
      })),
    ]),
  ];
  const sourceTitle = (source: Source) =>
    source.provider === "off"
      ? m(msg({ context: "read aloud disabled" })`Off`)
      : source.provider === "system"
        ? m(msg("System voices"))
        : source.provider === "local"
          ? m(msg`Local model on ${{ environment: source.label }}`)
          : m(
              msg`${{ provider: READ_ALOUD_LABELS[source.provider] }} via ${{ environment: source.label }}`,
            );
  const isCurrent = (source: Source) =>
    source.provider === settings.provider &&
    ("environmentId" in source ? source.environmentId === settings.environmentId : true);

  const chooseSource = async () => {
    const index = await chooseOption(
      m(msg("Speech provider")),
      sources.map((source) => ({ title: sourceTitle(source), selected: isCurrent(source) })),
    );
    const source = sources[index];
    if (!source || isCurrent(source)) return;
    if (source.provider === "off" || source.provider === "system") {
      change({ provider: source.provider, environmentId: null, model: "", voice: "" });
      return;
    }
    if (source.provider !== "local") {
      const confirmed = await confirmAlert({
        title: m(msg`Read replies aloud with ${{ name: READ_ALOUD_LABELS[source.provider] }}?`),
        message: m(
          msg`Replies you play are sent to ${{ company: CLOUD_SPEECH_PROVIDER_NAMES[source.provider] }} through ${{ environment: source.label }}, which bills its API key. The key is shared with dictation.`,
        ),
        confirmTitle: m(msg`Use ${{ provider: READ_ALOUD_LABELS[source.provider] }}`),
      });
      if (!confirmed) return;
    }
    change({
      provider: source.provider,
      environmentId: source.environmentId,
      model: "",
      voice: "",
    });
  };

  const voiceChoices =
    settings.provider === "system"
      ? systemVoices.map((voice) => ({ id: voice.identifier, name: voice.name }))
      : (selectedModel?.voices ?? []).map((voice) => ({
          id: voice,
          name: selectedModel?.voiceNames?.[voice] ?? voice,
        }));
  const chooseVoice = async () => {
    const choices = [
      { id: "", name: m(msg({ context: "default voice" })`Default`) },
      ...voiceChoices,
    ];
    const index = await chooseOption(
      m(msg({ context: "the speaker voice used to read text aloud" })`Voice`),
      choices.map((voice) => ({ title: voice.name, selected: voice.id === settings.voice })),
    );
    const voice = choices[index];
    if (voice && voice.id !== settings.voice) change({ voice: voice.id });
  };
  const chooseModel = async () => {
    const index = await chooseOption(
      m(msg({ context: "text-to-speech model setting" })`Model`),
      catalog.models.map((entry) => ({ title: entry.name, selected: entry.id === model })),
    );
    const next = catalog.models[index];
    if (next && next.id !== model) change({ model: next.id, voice: "" });
  };
  const chooseSpeed = async () => {
    const index = await chooseOption(
      m(msg("Speed")),
      READ_ALOUD_SPEEDS.map((speed) => ({
        title: m(msg`${{ speed: speedFormat.format(speed) }}×`),
        selected: speed === settings.speed,
      })),
    );
    const speed = READ_ALOUD_SPEEDS[index];
    if (speed !== undefined && speed !== settings.speed) change({ speed });
  };
  const changeInstall = (action: "download" | "cancel" | "remove") => {
    if (!prepared || !selectedModel) return;
    const key = installKey;
    if (action === "download") setInstalling(key);
    setError("");
    void runSpeech(
      action === "download"
        ? downloadSpeechSynthesisModel(prepared, selectedModel.id)
        : action === "cancel"
          ? cancelSpeechSynthesisModelDownload(prepared, selectedModel.id)
          : removeSpeechSynthesisModel(prepared, selectedModel.id),
    )
      .catch((cause) => {
        if (isSpeechModelBusyError(cause)) {
          setError(
            m(
              msg(
                "Only one model can be downloaded or changed at a time. Wait for the current one to finish, then try again.",
              ),
            ),
          );
          return;
        }
        setError(
          action === "download"
            ? (speechModelDownloadErrorDetail(cause) ??
                m(
                  msg(
                    "Could not download the model. Check the environment’s connection and disk space.",
                  ),
                ))
            : m(msg("Could not change the model. Try again.")),
        );
      })
      .finally(() => {
        if (action === "download") setInstalling((current) => (current === key ? null : current));
        setCatalogVersion((value) => value + 1);
      });
  };

  const providerDetail =
    settings.provider === "off"
      ? m(msg({ context: "read aloud disabled" })`Off`)
      : settings.provider === "system"
        ? m(msg("System voices"))
        : settings.provider === "local"
          ? (providerEnvironment ?? m(msg("Unavailable environment")))
          : m(
              msg`${{ provider: READ_ALOUD_LABELS[settings.provider] }} via ${{ environment: providerEnvironment ?? m(msg("unavailable environment")) }}`,
            );
  const installPercent =
    install?.downloaded === undefined ? 0 : Math.round((install.downloaded / install.size) * 100);
  const problem = error || catalogError || previewError || "";

  return (
    <SettingsSectionViews
      sectionId="read-aloud-section"
      environmentId={settings.environmentId ?? props.viewsEnvironmentId}
    >
      <GroupedSection
        title={m(msg("Read aloud"))}
        footer={m(
          msg(
            "Hosted providers receive response text through your selected environment, use API billing, and share keys with dictation. A local model runs on that environment. Reading pauses when the app goes to the background and stops when you leave the thread.",
          ),
        )}
      >
        <GroupedRow
          title={m(msg("Speech provider"))}
          detail={providerDetail}
          chevron
          onPress={() => void chooseSource()}
        />
        {settings.provider === "off" ? null : (
          <>
            {settings.provider !== "system" &&
            catalog.supportsModelSelection &&
            catalog.models.length > 0 ? (
              <GroupedRow
                title={m(msg({ context: "text-to-speech model setting" })`Model`)}
                detail={selectedModel?.name || model || m(msg("Choose a model"))}
                chevron
                onPress={() => void chooseModel()}
              />
            ) : null}
            {settings.provider === "system" ||
            (catalog.supportsVoiceSelection && catalog.models.length > 0) ? (
              <GroupedRow
                title={m(msg({ context: "the speaker voice used to read text aloud" })`Voice`)}
                detail={
                  voiceChoices.find((voice) => voice.id === settings.voice)?.name ||
                  settings.voice ||
                  m(msg({ context: "default voice" })`Default`)
                }
                chevron
                onPress={() => void chooseVoice()}
              />
            ) : null}
            <GroupedRow
              title={m(msg("Speed"))}
              detail={
                speedApplies
                  ? m(msg`${{ speed: speedFormat.format(settings.speed) }}×`)
                  : m(msg`${{ speed: speedFormat.format(1) }}×`)
              }
              {...(speedApplies
                ? {}
                : { subtitle: m(msg("This voice plays at normal speed on this device.")) })}
              disabled={!speedApplies}
              chevron={speedApplies}
              onPress={() => void chooseSpeed()}
            />
            <ToggleRow
              title={m(msg("Skip code blocks"))}
              value={settings.skipCodeBlocks}
              onChange={(skipCodeBlocks) => change({ skipCodeBlocks })}
            />
            <GroupedRow
              title={previewing ? m(msg("Stop preview")) : m(msg("Play preview"))}
              onPress={() =>
                previewing
                  ? readAloudController.stop()
                  : void readAloudController.start(
                      "preview",
                      m(msg("This is T3 Code. Your agent’s response is ready to read aloud.")),
                      settings,
                    )
              }
            />
          </>
        )}
      </GroupedSection>
      {install && prepared && selectedModel ? (
        <GroupedSection
          title={m(msg("Local model"))}
          footer={m(
            msg("Runs on the selected environment, so replies are read without leaving it."),
          )}
        >
          {downloading ? (
            <GroupedRow
              title={m(msg`Cancel ${{ name: selectedModel.name }} download`)}
              detail={
                install.state === "verifying"
                  ? m(msg("Verifying…"))
                  : m(msg`${{ percent: installPercent }}% downloaded`)
              }
              disabled={!canManage}
              onPress={() => changeInstall("cancel")}
            />
          ) : install.state === "installed" ? (
            <GroupedRow
              title={m(msg`Remove ${{ name: selectedModel.name }}`)}
              detail={m(msg("Installed"))}
              disabled={!canManage}
              onPress={() => changeInstall("remove")}
            />
          ) : (
            <GroupedRow
              title={m(msg`Download ${{ name: selectedModel.name }}`)}
              detail={m(msg`${{ size: Math.round(install.size / 1024 / 1024) }} MB`)}
              disabled={!canManage}
              onPress={() => changeInstall("download")}
            />
          )}
        </GroupedSection>
      ) : null}
      {keyMissing && keyProvider !== null && settings.environmentId !== null ? (
        <GroupedSection
          problem={
            canManage
              ? m(
                  msg`${{ environment: providerEnvironment ?? m(msg("This environment")) }} has no ${{ company: CLOUD_SPEECH_PROVIDER_NAMES[keyProvider] }} API key. Add one under Speech API key.`,
                )
              : m(
                  msg`${{ environment: providerEnvironment ?? m(msg("This environment")) }} has no ${{ company: CLOUD_SPEECH_PROVIDER_NAMES[keyProvider] }} API key. Ask an administrator there to add one.`,
                )
          }
        >
          {canManage ? (
            <GroupedRow
              icon="key"
              title={m(msg("Speech API key"))}
              chevron
              onPress={() => {
                const environmentId = settings.environmentId;
                if (environmentId !== null) navigation.push("CloudVoice", { environmentId });
              }}
            />
          ) : null}
        </GroupedSection>
      ) : null}
      {problem ? <Note tone="danger">{problem}</Note> : null}
    </SettingsSectionViews>
  );
}
