import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { EmptyState } from "../../components/ui/EmptyState";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { SourceFileSurface } from "../files/SourceFileSurface";
import { verifiedRevisions } from "./workspacePanels";

/**
 * A reviewed pull request revision a workspace panel opened, read-only, as web's source dialog shows
 * it. The host read and verified the text before opening it; this screen only shows that text.
 */
export function WorkspaceRevisionScreen({
  route,
}: StaticScreenProps<{ readonly revisionId: string }>) {
  const gt = useGT();
  const navigation = useNavigation();
  const overlap = useBarOverlap();
  const revision = verifiedRevisions.get(route.params.revisionId);
  const side = revision?.side === "base" ? gt`Base` : gt`Head`;
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={revision?.path.split("/").at(-1) ?? gt`Revision`}
        subtitle={
          revision
            ? gt`${{ repository: revision.repository }}#${{ number: revision.number }} · ${{ side }} ${{ commit: revision.commit.slice(0, 7) }}`
            : null
        }
        onBack={() => navigation.goBack()}
      />
      <View className="flex-1" style={{ marginTop: overlap }}>
        {revision ? (
          <SourceFileSurface
            contents={revision.text}
            path={revision.path}
            initialLine={revision.line ?? null}
          />
        ) : (
          <EmptyState
            title={gt`This revision is no longer open`}
            detail={gt`Open it again from its workspace panel.`}
            variant="plain"
          />
        )}
      </View>
    </View>
  );
}
