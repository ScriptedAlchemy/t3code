import { T, useGT } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import type { ReactNode } from "react";

import { SettingsRow, SettingsSection } from "./settingsLayout";

export interface PluginAccount {
  readonly instanceId: string;
  readonly name: string;
}

/** What a provider plugin's accounts section says, wherever its data comes from. */
export interface PluginAccountsState {
  readonly addsProvider: boolean;
  readonly active: boolean;
  readonly canChange: boolean;
  readonly needsSetup: boolean;
  readonly restartRequired: boolean;
  readonly hasConnectable: boolean;
  readonly accounts: ReadonlyArray<PluginAccount>;
}

/** The link that fills an account's row, opening that account in Providers. */
export const ACCOUNT_LINK_CLASSNAME =
  "outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring";

export function AccountChevron() {
  return (
    <ChevronRightIcon
      aria-hidden
      className="absolute end-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground sm:end-4"
    />
  );
}

/**
 * The accounts that use a provider plugin, each opening in Providers. The caller supplies the way
 * there: a route link on desktop, an action the native client checks and does on a phone.
 */
export function PluginAccountsSection(props: {
  readonly state: PluginAccountsState;
  readonly headerAction: ReactNode;
  readonly renderAccount: (account: PluginAccount) => ReactNode;
}) {
  const gt = useGT();
  const { state } = props;
  return (
    <SettingsSection
      id="plugin-accounts"
      title={gt`Accounts`}
      description={
        state.addsProvider
          ? gt`You add and change these accounts in Providers.`
          : gt`Each account chooses its own connection in Providers.`
      }
      headerAction={props.headerAction}
    >
      {state.accounts.length === 0 ? (
        <p className="px-3 py-4 text-sm text-muted-foreground sm:px-4">
          {!state.active || !state.canChange ? (
            <T>No accounts use this plugin.</T>
          ) : state.needsSetup ? (
            <T>Finish the options above first, then connect an account.</T>
          ) : state.restartRequired && !state.hasConnectable ? (
            <T>You can connect accounts after the restart.</T>
          ) : (
            <T>No accounts use this plugin yet.</T>
          )}
        </p>
      ) : (
        state.accounts.map((account) => (
          <SettingsRow
            key={account.instanceId}
            className="relative pe-9 wrap-anywhere hover:bg-accent/30 sm:pe-10"
            title={props.renderAccount(account)}
          />
        ))
      )}
    </SettingsSection>
  );
}
