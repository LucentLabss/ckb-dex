// Starts the backend HTTP and WebSocket services after MongoDB is ready and handles graceful shutdown.
import { createExpressServer } from "./app.js";
import DexOrderBot from "./bot/index.js";
import LiquidityMaker from "./bot/liquidity-maker.js";
import AppConfiguration from "./config.js";
import { Database } from "./services/index.js";
import { backfillSortKeys, cleanupObsoleteOrders, dropUniqueSettlementIndex, restoreOrder } from "./services/backfill.js";
import { createChainVerification, registerChainVerification } from "./services/chain-verifier.js";
import { Config } from "./types/index.js";

export let config: Config | undefined = undefined;

(async function main() {
  config = await new AppConfiguration().getEnvironment();
  registerChainVerification(createChainVerification(config));
  const dexOrderBot = new DexOrderBot(config, config.botPollInterval);
  await dexOrderBot.init();
  const databaseConnection = new Database(config.mongodbUrl);

  /**Connect to database before any other server startup action */
  await databaseConnection.connect();
  await backfillSortKeys();
  await dropUniqueSettlementIndex();
  const cleanedOrders = await cleanupObsoleteOrders(config);
  if (cleanedOrders > 0) {
    console.info(`Cleaned up ${cleanedOrders} obsolete order(s) from previous script/market versions`);
  }
  const testOrderId = "0xe823837a488a15bc46f1b999cafa47ea187b0ccae1004eb15a711b063576950b:1";
  if (await restoreOrder(testOrderId)) {
    console.info(`Restored order ${testOrderId} to LIVE`);
  }

  const app = createExpressServer(config, {
    isReady: () => databaseConnection.isConnected(),
  });

  const server = app.listen(config.port, "0.0.0.0", () => {
    console.log(`Server listening at: http://0.0.0.0:${config?.port}/api/v${config?.apiVersion}`)
  })

  const realtime = (app as any).locals.realtime;
  if (realtime) {
    realtime.attach(server);
  }

  //Start dex order bot
  dexOrderBot.start();

  // Optional liquidity wallet: keeps standing quotes the matcher settles user orders against.
  const liquidityMaker = LiquidityMaker.fromConfig(config);
  if (liquidityMaker) {
    const { address, lockHash } = await liquidityMaker.init();
    dexOrderBot.setNoSelfTradeOwner(lockHash);
    liquidityMaker.start();
    console.info(`Liquidity wallet active. Fund this address with LUCL and CKB: ${address}`);
  }

  const shutdown = async (): Promise<void> => {
    console.info('Shutting down CKB Dex backend API');
    dexOrderBot.stop();
    liquidityMaker?.stop();
    await realtime?.close();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });

    await databaseConnection.disconnect();
  };

  /** For Graceful shutdown */
  process.once('SIGINT', () => {
    shutdown().then(() => process.exit(0), (error) => {
      console.error('Shutdown failed', error);
      process.exit(1);
    });
  });

  process.once('SIGTERM', () => {
    shutdown().then(() => process.exit(0), (error) => {
      console.error('Shutdown failed', error);
      process.exit(1);
    });
  });
})().catch((error) => {
  console.error("Fatal startup error", error);
  process.exit(1);
});
