import { msg } from "gt-i18n";
import { useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { SourceView } from "../files/SourceView.tsx";
import { verifiedRevisions } from "./workspacePanels.ts";

/**
 * apps/mobile's WorkspaceRevisionScreen: a reviewed pull request revision a workspace panel opened,
 * read-only. The host read and verified the text before opening it; this screen only shows it.
 */
export function WorkspaceRevisionScreen() {
  const m = useMessages();
  const theme = useTheme();
  const { revisionId } = useRoute().params as DetailRoutes["PluginWorkspaceRevision"];
  const revision = verifiedRevisions.get(revisionId);
  const side = revision?.side === "base" ? m(msg("Base")) : m(msg("Head"));
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: revision?.path.split("/").at(-1) ?? m(msg("Revision")),
          ...(revision
            ? {
                subtitle: m(
                  msg`${{ repository: revision.repository }}#${{ number: revision.number }} · ${{ side }} ${{ commit: revision.commit.slice(0, 7) }}`,
                ),
              }
            : {}),
        }}
      />
      {revision ? (
        <SourceView
          path={revision.path}
          contents={revision.text}
          wordWrap={false}
          {...(revision.line === undefined ? {} : { initialLine: revision.line })}
        />
      ) : (
        <ListMessage
          icon="doc.text"
          title={m(msg("This revision is no longer open"))}
          detail={m(msg("Open it again from its workspace panel."))}
        />
      )}
    </View>
  );
}
