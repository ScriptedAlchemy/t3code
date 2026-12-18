import { nodeRemote } from "./federation.shared.config.ts";

export default nodeRemote("transaction-node", "t3_transaction_fixture_node", {
  "./transaction": "./src/transactionServer.ts",
});
