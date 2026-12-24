import {
  usePluginActions,
  usePluginProjectNavigation,
  type PluginPageProps,
  type UiPlugin,
} from "@t3tools/plugin-api/ui";
import { useState, useSyncExternalStore } from "react";

import {
  requestNavigationIdentity,
  requestPage,
  requestPageButton,
  requestPanel,
  requestPanelButton,
} from "./requestNavigationMetadata.ts";

type Request = Parameters<
  NonNullable<ReturnType<typeof usePluginActions>>["openRuntimeRequest"]
>[0];

// Opening a request by route unmounts the page, so what it needs on return lives here.
let latest: Request | undefined;
let returnFocus = false;

const decode = (key: string) =>
  JSON.parse(atob(key.replaceAll("-", "+").replaceAll("_", "/"))) as Request;
const noSubscription = () => () => {};

function OpenRequest(props: { label: string; request: Request | undefined; restores?: boolean }) {
  const { request } = props;
  const actions = usePluginActions();
  const navigation = usePluginProjectNavigation();
  const listed = useSyncExternalStore(
    navigation?.subscribe ?? noSubscription,
    () =>
      request?.projectId === undefined ||
      navigation?.getSnapshot().some(({ projectId }) => projectId === request.projectId) === true,
  );
  const [result, setResult] = useState("");
  const [returning] = useState(() => {
    const restores = props.restores === true && returnFocus;
    if (restores) returnFocus = false;
    return restores;
  });
  const ready = actions !== undefined && request !== undefined && listed;
  const open = async () => {
    if (!ready) return;
    latest = request;
    // Another project's request opens over the page, which stays mounted.
    returnFocus = props.restores === true && request.projectId === undefined;
    const opened = await actions.openRuntimeRequest(request);
    if (opened.status !== "completed") returnFocus = false;
    setResult(JSON.stringify(opened));
  };
  return (
    <>
      <button
        // A disabled button cannot take focus, so it mounts again once it can.
        key={String(ready)}
        type="button"
        value={request?.requestId}
        autoFocus={returning}
        disabled={!ready}
        onClick={() => void open()}
      >
        {props.label}
      </button>
      <output>{result}</output>
    </>
  );
}

function Overview({ resultKey }: PluginPageProps) {
  return (
    <OpenRequest
      label={requestPageButton}
      request={resultKey === undefined ? undefined : decode(resultKey)}
      restores
    />
  );
}

function Shelf() {
  return <OpenRequest label={requestPanelButton} request={latest} />;
}

export const uiPlugin = {
  ...requestNavigationIdentity,
  target: "web",
  contributions: [
    { localId: requestPage.localId, kind: requestPage.kind, Component: Overview },
    { localId: requestPanel.localId, kind: requestPanel.kind, Component: Shelf },
  ],
} satisfies UiPlugin;
