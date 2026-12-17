import {
  isProviderPreparationLocked,
  providerPreparationPresetChoices,
} from "@t3tools/client-runtime/provider-plugins";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import {
  readProviderPreparationSelection,
  withProviderPreparationSelection,
  type ServerProvider,
} from "@t3tools/contracts";
import { View } from "react-native";

import { ControlPill } from "../../components/ui/ControlPill";
import { Menu } from "../../components/ui/Menu";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import { AppText as Text } from "../../components/ui/AppText";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { SettingsTarget } from "./settings-environment-filter";

export function ProviderPreparationRow({
  provider,
  environment,
  showAccountName = false,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
  readonly showAccountName?: boolean;
}) {
  const { instanceId } = provider;
  const { environmentId, serverConfig } = environment;
  const canUpdate = useAtomValue(
    serverEnvironment.mutateProviderInstance.permissionAtom(environmentId),
  );
  const instance = serverConfig.settings.providerInstances[instanceId] ?? {
    driver: provider.driver,
  };
  const selected = readProviderPreparationSelection(instance.environment);
  const choices = providerPreparationPresetChoices(serverConfig.providerPlugins, instance);
  const locked = isProviderPreparationLocked(serverConfig.managedPolicy, instance.driver);
  const gt = useGT();
  const m = useMessages();
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
    reportDefect: false,
  });
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save(next: string | undefined) {
    if (!canUpdate || locked || pendingRef.current || next === selected) return;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const result = await mutate({
      environmentId,
      input: {
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId,
          instance: withProviderPreparationSelection(instance, next),
        },
      },
    });
    pendingRef.current = false;
    setPending(false);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt`Could not save the provider preparation.`,
      );
    }
  }
  if (selected === undefined && choices.length === 0) return null;
  const label = gt`Provider preparation`;
  const direct = gt({ context: "provider preparation" })`Direct`;
  const selectedChoice = choices.find(({ value }) => value === selected);
  const catalog = provider.preparationCatalog;
  const unavailable =
    selected !== undefined && (selected === null || provider.availability === "unavailable");
  const selectedLabel =
    selected === undefined
      ? direct
      : unavailable
        ? gt`Unavailable`
        : (selectedChoice?.label ?? selected);
  return (
    <>
      <View className="flex-row items-center justify-between gap-3 px-4 pb-3">
        <View className="min-w-0 flex-1">
          <Text className="text-foreground" numberOfLines={1}>
            {showAccountName ? (provider.displayName ?? provider.driver) : label}
          </Text>
          <Text className="text-sm text-foreground-muted">
            {unavailable
              ? (provider.unavailableReason ??
                gt`Choose an available preparation or return to Direct.`)
              : catalog && catalog.selection === selected
                ? gt`Endpoint ${{ number: catalog.endpoint }} · Startup catalog (${{ count: catalog.modelCount }})`
                : selectedLabel}
          </Text>
        </View>
        {canUpdate && !locked && !pending ? (
          <Menu
            accessible
            accessibilityRole="button"
            accessibilityLabel={label}
            title={label}
            actions={[
              { id: "", title: direct, state: selected === undefined ? "on" : "off" },
              ...choices.map(({ value, label }) => ({
                id: value,
                title: label,
                state: value === selected ? ("on" as const) : ("off" as const),
              })),
            ]}
            onPressAction={({ nativeEvent }) => void save(nativeEvent.event || undefined)}
          >
            <ControlPill label={selectedLabel} accessibilityLabel={label} />
          </Menu>
        ) : null}
      </View>
      {error ? (
        <Text accessibilityRole="alert" className="px-4 pb-3 text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </>
  );
}
