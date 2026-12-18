import { webRemote } from "./federation.shared.config.ts";

export default webRemote("transaction-web", "t3_transaction_fixture_web", {
  "./transaction": "./src/transactionClient.tsx",
});
