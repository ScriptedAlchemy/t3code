import type { PluginCatalogEntry, PluginKind } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import type { usePluginCatalog } from "./pluginCatalog";
import { isOfficialPlugin, pluginSource } from "./pluginCatalog.logic";

interface Confirmation {
  readonly title: string;
  readonly description: ReactNode;
  readonly confirm: string;
  readonly destructive?: boolean;
  readonly providerSetting?: boolean;
  readonly run: () => Promise<unknown>;
}

/** Two sources can list one plugin, so its progress belongs to the listing. */
export const installKey = (plugin: PluginCatalogEntry) =>
  `install:${plugin.registryId}:${plugin.pluginId}`;

/** The plugin changes both pages offer, each behind the confirmation it needs. */
export function usePluginActions(
  api: ReturnType<typeof usePluginCatalog>,
  environmentLabel: string,
  onInstalled?: (plugin: PluginCatalogEntry) => void,
) {
  const gt = useGT();
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [open, setOpen] = useState(false);
  const allowed = confirmation?.providerSetting ? api.canChangeSettings : api.canChange;
  if (open && !allowed) setOpen(false);
  const submitted = useRef(false);
  const mounted = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- An install can finish after its page closed or switched environment, and must not navigate then.
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const ask = (next: Confirmation) => {
    submitted.current = false;
    setConfirmation(next);
    setOpen(true);
  };
  const reportError = (title: string, message: string) => {
    toastManager.add({
      type: "error",
      title,
      description: [environmentLabel, message].join(" · "),
    });
  };
  const run = async (...args: Parameters<typeof api.change>) => {
    const result = await api.change(...args);
    if (!result.ok) reportError(gt`Could not change plugins`, result.message);
    return result.ok;
  };
  const checkForUpdates = async () => {
    const result = await api.checkForUpdates();
    if (!result.ok) reportError(gt`Could not check for updates`, result.message);
  };
  const fetchRelease = async (plugin: PluginCatalogEntry) => {
    if (!plugin.registryId) return false;
    const { registryId, pluginId } = plugin;
    return run({ action: "install", registryId, pluginId }, installKey(plugin));
  };
  /** The accounts a provider plugin takes down with it. */
  const affected = (plugin: PluginCatalogEntry, rest: ReactNode) =>
    plugin.usedBy.length === 0 ? (
      rest
    ) : (
      <>
        <T>These accounts will stop working. Their settings are kept.</T>
        <ul className="my-2 list-disc ps-5 text-foreground">
          {plugin.usedBy.map(({ instanceId, name }) => (
            <li key={instanceId}>{name}</li>
          ))}
        </ul>
        {rest}
      </>
    );

  const install = (plugin: PluginCatalogEntry) => {
    const source = pluginSource(api.catalog, plugin);
    const publisher = plugin.publisher ?? plugin.pluginId;
    ask({
      title: gt`Install ${{ plugin: plugin.title }}?`,
      description:
        api.catalog && !isOfficialPlugin(api.catalog, plugin) ? (
          <>
            <p>{gt`By ${{ publisher }}`}</p>
            <p className="mb-2 font-medium text-foreground">{source}</p>
            <T>
              T3 Code does not review this plugin. It runs with full access to{" "}
              <Var>{environmentLabel}</Var>, so install it only if you trust the publisher.
            </T>
          </>
        ) : (
          <T>
            Published by <Var>{publisher}</Var>. Source: <Var>{source}</Var>. The plugin runs with
            full access to <Var>{environmentLabel}</Var>.
          </T>
        ),
      confirm: gt({ context: "verb, installs a plugin" })`Install`,
      run: async () => {
        if ((await fetchRelease(plugin)) && mounted.current) onInstalled?.(plugin);
      },
    });
  };
  const update = (plugin: PluginCatalogEntry) => {
    if (plugin.update !== "digest-changed") {
      void fetchRelease(plugin);
      return;
    }
    ask({
      title: gt`Replace ${{ plugin: plugin.title }}?`,
      description: (
        <T>
          <Var>{pluginSource(api.catalog, plugin)}</Var> changed the files of a release you already
          installed. Publishers normally release a new version instead. Continue only if you know
          why they changed.
        </T>
      ),
      confirm: gt`Replace files`,
      destructive: true,
      run: () => fetchRelease(plugin),
    });
  };
  const enable = (plugin: PluginCatalogEntry) =>
    void run({ action: "enable", pluginId: plugin.pluginId });
  const allowAccounts = ({ pluginId, accountRequest }: PluginCatalogEntry) => {
    if (accountRequest)
      void run({ action: "allowAccounts", pluginId, source: accountRequest.source });
  };
  const disable = (plugin: PluginCatalogEntry) => {
    const { pluginId } = plugin;
    if (plugin.usedBy.length === 0) {
      void run({ action: "disable", pluginId });
      return;
    }
    ask({
      title: gt`Disable ${{ plugin: plugin.title }}?`,
      description: affected(plugin, null),
      confirm: gt`Disable`,
      run: () => run({ action: "disable", pluginId }),
    });
  };
  const uninstall = (plugin: PluginCatalogEntry) => {
    const { pluginId } = plugin;
    ask({
      title: gt`Uninstall ${{ plugin: plugin.title }}?`,
      description: affected(
        plugin,
        <>
          <T>
            This deletes the plugin from <Var>{environmentLabel}</Var>. Rolling back can't restore
            it.
          </T>{" "}
          {plugin.kind === "feature" ? (
            <T>T3 Code also forgets what you allowed it to do. Data it saved stays.</T>
          ) : null}
        </>,
      ),
      confirm: gt`Uninstall`,
      destructive: true,
      run: () => run({ action: "uninstall", pluginId }),
    });
  };
  const rollback = async (kind: PluginKind) => {
    const result = await api.change({ action: "previewRollback", kind });
    if (!mounted.current) return;
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not change plugins`,
        description: result.message,
      });
      return;
    }
    const { rollback: target, plugins } = result.value;
    if (!target) return;
    const current = plugins.filter((plugin) => plugin.kind === kind && plugin.installed);
    const ids = new Set([...current, ...target.plugins].map(({ pluginId }) => pluginId));
    const editor = current
      .flatMap((plugin) => plugin.composerEditors ?? [])
      .find((item) => item.selected)?.id;
    const describe = (release?: { releaseId: string; enabled: boolean }) =>
      release
        ? [release.releaseId, release.enabled ? gt`Enabled` : gt`Disabled`].join(" · ")
        : gt`Not installed`;
    ask({
      title: kind === "provider" ? gt`Roll back provider plugins?` : gt`Roll back app plugins?`,
      description: (
        <>
          <T>
            This undoes the last change on <Var>{environmentLabel}</Var>, such as an install or an
            update. It can't restore an uninstalled plugin.
          </T>
          <ul className="mt-3 max-h-60 space-y-2 overflow-auto break-all">
            {Array.from(ids, (id) => {
              const plugin = current.find((item) => item.pluginId === id);
              const before = plugin?.installed;
              const after = target.plugins.find((item) => item.pluginId === id);
              const sameRelease = before?.releaseId === after?.releaseId;
              if (
                sameRelease &&
                before?.enabled === after?.enabled &&
                before?.digest === after?.digest
              )
                return null;
              return (
                <li key={id}>
                  <div className="font-medium text-foreground">{plugin?.title ?? id}</div>
                  <div>
                    {describe(before)} → {describe(after)}
                  </div>
                  {sameRelease && before?.digest !== after?.digest ? gt`Files changed` : null}
                  {plugin && before?.enabled && !after?.enabled ? affected(plugin, null) : null}
                </li>
              );
            })}
            {editor !== target.selectedEditor ? (
              <li>
                <div className="font-medium text-foreground">{gt`Composer`}</div>
                {editor ?? gt`Default`} → {target.selectedEditor ?? gt`Default`}
              </li>
            ) : null}
          </ul>
        </>
      ),
      confirm: gt`Roll back`,
      run: () => run({ action: "rollback", kind, revision: target.revision }),
    });
  };

  const dialog = (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{confirmation?.title}</AlertDialogTitle>
          <AlertDialogDescription render={<div />}>
            {confirmation?.description}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            disabled={!allowed}
            variant={confirmation?.destructive ? "destructive" : "default"}
            onClick={() => {
              if (submitted.current) return;
              submitted.current = true;
              setOpen(false);
              void confirmation?.run();
            }}
          >
            {confirmation?.confirm}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
  return {
    ask,
    reportError,
    run,
    checkForUpdates,
    install,
    update,
    enable,
    allowAccounts,
    disable,
    uninstall,
    rollback,
    dialog,
  };
}

export type PluginActions = ReturnType<typeof usePluginActions>;
