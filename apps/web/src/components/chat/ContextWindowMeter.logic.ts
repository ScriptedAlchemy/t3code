import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import { getDisplayModelName, type ModelEsque } from "./providerIconUtils";

export function resolveContextWindowModelDisplayName(
  selection: ModelSelection | null | undefined,
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>,
): string | null {
  if (!selection) {
    return null;
  }

  const selectedModel = modelOptionsByInstance
    .get(selection.instanceId)
    ?.find((model) => model.slug === selection.model);

  return selectedModel ? getDisplayModelName(selectedModel) : selection.model;
}

export function formatMeterCompactionMessage(
  modelDisplayName: string | null | undefined,
  autoCompactThreshold?: number | null,
  resolve: MessageResolver = mSource,
  locale?: string,
): string {
  if (!modelDisplayName || (autoCompactThreshold != null && autoCompactThreshold > 0)) {
    return formatContextWindowCompactionMessage(autoCompactThreshold, resolve, locale);
  }
  return resolve(
    msg`Context for ${{
      model: modelDisplayName,
    }} compacts automatically when needed.`,
  );
}

export function shouldReserveContextWindowMeter(input: {
  readonly meterEnabled: boolean;
  readonly detailLoading: boolean;
  readonly threadStarted: boolean;
  readonly providerReportsContextWindow: boolean | null;
}): boolean {
  return (
    input.meterEnabled &&
    input.detailLoading &&
    input.threadStarted &&
    input.providerReportsContextWindow !== false
  );
}

export function formatContextWindowCost(cost: {
  readonly amount: number;
  readonly currency: string;
}): string {
  const fractionDigits = Math.abs(cost.amount) > 0 && Math.abs(cost.amount) < 0.01 ? 4 : 2;
  return `${cost.currency} ${cost.amount.toFixed(fractionDigits)}`;
}
