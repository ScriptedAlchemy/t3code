import { defineNativePlugin, useNativePage } from "@t3tools/plugin-api/native";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  FeatureProjectStorageCommit,
  FeatureProjectStorageError,
  FeatureProjectStorageRecord,
} from "@t3tools/plugin-api/feature-project-storage";
import { createElement, useEffect, useState } from "react";
import { Pressable, Text, View, useColorScheme } from "react-native";
import { notesService } from "./notesService";

const serverRead = process.env.EXPO_PUBLIC_T3_NATIVE_FIXTURE_SERVER_READ === "1";
const readNotes = {
  localId: "read-notes",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({}),
  output: Schema.Struct({
    revision: FeatureProjectStorageCommit.fields.expectedRevision,
    record: Schema.NullOr(FeatureProjectStorageRecord),
  }),
  error: FeatureProjectStorageError,
};

function NoteButton({ title, onPress, disabled = false }) {
  const dark = useColorScheme() === "dark";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={{ minHeight: 48, alignItems: "center", justifyContent: "center" }}
    >
      <Text style={{ color: dark ? "#80bfff" : "#135c9e", opacity: disabled ? 0.6 : 1 }}>
        {title}
      </Text>
    </Pressable>
  );
}

function Notes({ parameters }) {
  const page = useNativePage();
  const [label, setLabel] = useState("");
  const [scopedNote, setScopedNote] = useState("");
  const [projectNote, setProjectNote] = useState("");
  useEffect(() => {
    let mounted = true;
    void import("./label").then((module) => {
      if (mounted) setLabel(module.label);
    });
    return () => {
      mounted = false;
    };
  }, []);
  return (
    <View style={{ padding: 20, gap: 12 }}>
      <Text accessibilityRole="header">Federated notes</Text>
      <Text>{label || "Loading native extension"}</Text>
      {parameters.note ? <Text>{parameters.note}</Text> : null}
      <Text>{page.scope.threadId ?? "Open this page from a thread to insert context."}</Text>
      {scopedNote ? <Text>{scopedNote}</Text> : null}
      {serverRead ? (
        <>
          <NoteButton
            title="Read server project note"
            disabled={!page.scope.threadId}
            onPress={async () => {
              const result = await page.readServer(readNotes, {});
              if (result.ok) {
                const note = result.value.record?.value?.note;
                setProjectNote(
                  typeof note === "string"
                    ? `Server project note: ${note}`
                    : "No server project note",
                );
              } else if (result.code !== "cancelled") {
                setProjectNote(`Server read: ${result.code}`);
              }
            }}
          />
          {projectNote ? <Text>{projectNote}</Text> : null}
        </>
      ) : null}
      <NoteButton
        title="Read scoped note"
        disabled={!page.scope.threadId}
        onPress={async () => {
          const result = await page.service("note", notesService, "Scoped native note");
          if (result.ok) setScopedNote(result.value);
        }}
      />
      <NoteButton
        title="Open note sheet"
        onPress={() => page.openPage("note", { note: "Keep this native route" })}
      />
      <NoteButton
        title="Insert note"
        disabled={!page.canInsertComposerToken}
        onPress={() =>
          page.insertComposerToken({ kind: "text", text: "Review the native extension result." })
        }
      />
      <NoteButton
        title="Insert workspace file"
        disabled={!page.canInsertComposerToken}
        onPress={() => page.insertComposerToken({ kind: "file", path: "README.md" })}
      />
    </View>
  );
}

function Note({ parameters }) {
  const page = useNativePage();
  return (
    <View style={{ padding: 20, gap: 12 }}>
      <Text>{parameters.note}</Text>
      <NoteButton title="Back to notes" onPress={page.back} />
    </View>
  );
}

export const nativePlugin = defineNativePlugin(
  {
    pluginId: serverRead ? "t3/transaction-fixture" : "example/native-notes",
    releaseId: serverRead
      ? "transaction-v1"
      : (process.env.EXPO_PUBLIC_T3_NATIVE_FIXTURE_RELEASE_ID ?? "v1"),
    hostApiVersion: "1",
  },
  [
    { localId: "notes", Component: Notes },
    {
      localId: "note",
      Component: Note,
      decodeParameters: (input) => ({ note: input.note ?? "Native note" }),
    },
  ],
  { react: createElement, reactNative: View, effect: Effect.succeed },
);
