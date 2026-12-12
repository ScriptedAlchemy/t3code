import { writeFileAtomically } from "../lib/atomic-file";
import { makeFileThreadPolicyRecoveryStore } from "./thread-policy-recovery-storage-file";

const openRecoveryFile = async () => {
  const { File, Paths } = await import("expo-file-system");
  return new File(Paths.document, "thread-policy-recovery.json");
};

/** A file outside the client cache, so a reload after a lost reply retries the same command id. */
export const mobileThreadPolicyRecoveryStore = makeFileThreadPolicyRecoveryStore({
  read: async () => {
    const file = await openRecoveryFile();
    return file.exists ? await file.text() : null;
  },
  write: async (value) => writeFileAtomically(await openRecoveryFile(), value),
});
