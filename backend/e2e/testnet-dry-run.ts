import "dotenv/config";
import { randomBytes } from "node:crypto";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

// Everything that matters is set before the configuration is read.
process.env.CKB_NETWORK = "testnet";
process.env.LIQUIDITY_DRY_RUN = "true";
process.env.LIQUIDITY_BOT_ENABLED = "true";
process.env.LIQUIDITY_INITIAL_PRICE ||= "100000000";
const usingEnvKey = Boolean(process.env.LIQUIDITY_BOT_PRIVATE_KEY?.trim());
if (!usingEnvKey) process.env.LIQUIDITY_BOT_PRIVATE_KEY = `0x${randomBytes(32).toString("hex")}`;

const { default: AppConfiguration } = await import("../src/config.js");
const { default: LiquidityMaker } = await import("../src/bot/liquidity-maker.js");

const notices: string[] = [];
const infos: string[] = [];
const warn = console.warn;
const info = console.info;
console.warn = (...args: unknown[]) => { notices.push(args.join(" ")); };
console.info = (...args: unknown[]) => { infos.push(args.join(" ")); };

const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri("testnet-dry-run"));
let failed = false;
try {
  const config = await new AppConfiguration().getEnvironment();
  const maker = LiquidityMaker.fromConfig(config);
  if (!maker) throw new Error("The liquidity wallet is not configured");
  const { address } = await maker.init();
  const signer = (maker as any).signer;
  const before = await signer.getBalance();
  await maker.runCycle();
  await maker.runCycle();
  const after = await signer.getBalance();
  console.warn = warn;
  console.info = info;

  console.log(`Wallet (${usingEnvKey ? "from .env" : "random, unfunded"}): ${address}`);
  console.log(`Free CKB before/after: ${before} / ${after} shannons`);
  for (const line of [...new Set(notices)]) console.log("  ", line);
  const sent = infos.filter((l) => /LiquidityMaker placed|replacing/.test(l));
  if (sent.length > 0) throw new Error(`A transaction was sent: ${sent.join("; ")}`);
  if (before !== after) throw new Error("The wallet's balance changed");
  const understood = notices.some((l) => /dry run: would place|not enough/.test(l));
  if (!understood) throw new Error("The wallet neither built a quote nor explained why not");
  console.log("PASS  testnet dry run: quotes built or explained, nothing sent");
} catch (err) {
  failed = true;
  console.warn = warn;
  console.info = info;
  console.error("FAIL ", (err as Error).message);
} finally {
  await mongoose.disconnect();
  await mongod.stop();
}
process.exit(failed ? 1 : 0);
