import { makeUnconfirmedSideChatForks } from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import * as SecureStore from "expo-secure-store";

const deviceOnly = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
// Secure store keys allow only letters, digits, ".", "-" and "_".
const secureKey = (key: string) => key.replace(/[^\w.-]/g, "_");
export const unconfirmedForks = makeUnconfirmedSideChatForks(() => ({
  getItem: (key) => SecureStore.getItem(secureKey(key), deviceOnly),
  setItem: (key, value) => SecureStore.setItem(secureKey(key), value, deviceOnly),
  removeItem: (key) => SecureStore.deleteItemAsync(secureKey(key), deviceOnly),
}));
