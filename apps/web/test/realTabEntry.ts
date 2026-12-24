import * as draftStore from "../src/composerDraftStore";
import * as draftSync from "../src/composerDraftSync";

Object.assign(window, { app: { ...draftStore, ...draftSync } });
