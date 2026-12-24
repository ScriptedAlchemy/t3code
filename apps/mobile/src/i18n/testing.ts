import { getGT, initializeGT } from "gt-react-native/testing";

import { DEFAULT_LOCALE } from "./locales";

await initializeGT({ defaultLocale: DEFAULT_LOCALE });

export const sourceGT = await getGT();
export { mSource as sourceMessages } from "gt-react-native/testing";
