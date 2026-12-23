// Verifies the liquidity wallet's pricing, quote bookkeeping, reference price and its exclusion from self-trades.
import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import DexOrderBot, { type OrderDoc } from "./index.js";
import LiquidityMaker, { isDepleted, needsRequote, quotePrices, referenceFromTrade, skewedCenter } from "./liquidity-maker.js";
import OrderModel from "../models/order.js";
import TradeModel from "../models/trade.js";
import { parseLiquidityConfig } from "../config.js";
import { getDeployment } from "../../../shared/deployment.mjs";
import type { Config, Hex, LiquidityConfig } from "../types/index.js";

const deployment = getDeployment("testnet");
const base = deployment.market!.config.base as Hex;
const dex = deployment.dex;
const KEY = `0x${"07".repeat(32)}` as Hex;

const liquidity: LiquidityConfig = {
  privateKey: KEY,
  spreadBps: 100,
  orderSize: 100n,
  requoteBps: 50,
  intervalMs: 10_000,
  minCkbReserve: 200n * 100_000_000n,
  dryRun: false,
  skewBps: 0,
  refillBelowPct: 50,
  refillCooldownMs: 60_000,
};
const config = {
  ckbNetwork: "testnet",
  ckbRpcUrl: "http://127.0.0.1:8114",
  dexOrderLockScript: { codeHash: dex.codeHash, hashType: dex.hashType, args: "0x" },
} as unknown as Config;

let mongod: MongoMemoryServer;
before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("liquidity-maker"));
});
after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});
beforeEach(async () => {
  await Promise.all([OrderModel.deleteMany({}), TradeModel.deleteMany({})]);
});

interface Calls {
  placed: Array<{ direction: string; price: number }>;
  cancelled: string[];
}

/** A maker whose chain-facing steps are recorded instead of sent. */
async function makeMaker(overrides: Partial<LiquidityConfig> = {}) {
  const maker = new LiquidityMaker(config, { ...liquidity, ...overrides });
  await maker.init();
  const calls: Calls = { placed: [], cancelled: [] };
  Object.assign(maker, {
    place: async (direction: string, price: number) => {
      calls.placed.push({ direction, price });
    },
    cancel: async (order: { _id: string }) => {
      calls.cancelled.push(order._id);
    },
  });
  return { maker, calls };
}

async function addTrade(price: string, who: { buyer?: Hex; seller?: Hex } = {}) {
  await TradeModel.create({
    _id: `trade-${Math.random()}`,
    settlementTxHash: "0x01",
    buyOrderOutPoint: { txHash: "0x02", index: "0x0" },
    sellOrderOutPoint: { txHash: "0x03", index: "0x0" },
    buyerLockHash: who.buyer ?? `0x${"b1".repeat(32)}`,
    sellerLockHash: who.seller ?? `0x${"b2".repeat(32)}`,
    xudtTypeHash: base,
    tokenAmount: "10",
    price,
    paidCapacity: "0",
    blockNumber: "1",
    blockHash: "0x04",
    confirmedAtBlock: "1",
    blockNum: 1,
    status: "CONFIRMED",
    lastEventId: "e",
  });
}

async function addQuote(
  owner: Hex, direction: "ASK" | "BID", price: string, status = "LIVE",
  id = `${direction}-${price}-${status}`, extra: Record<string, string> = {},
) {
  await OrderModel.collection.insertOne({
    _id: id as never,
    ownerLockHash: owner,
    direction,
    status,
    pricePerToken: price,
    remainingBase: "100",
    ...extra,
    capacity: "50000000000",
    outPoint: { txHash: `0x${Buffer.from(id).toString("hex")}`, index: "0x0" },
  });
  return id;
}

test("quotes sit the spread above and below the reference price", () => {
  const { ask, bid } = quotePrices(1_000, 100);
  assert.equal(Math.round(ask), 1_010);
  assert.equal(Math.round(bid), 990);
});

test("a trade against the bot has its own spread taken back out of the reference", () => {
  assert.equal(Math.round(referenceFromTrade(1_010, "SELL", 100)), 1_000);
  assert.equal(Math.round(referenceFromTrade(990, "BUY", 100)), 1_000);
  assert.equal(referenceFromTrade(1_234, undefined, 100), 1_234);
});

test("a quote is only replaced once it drifts past the threshold", () => {
  assert.equal(needsRequote(1_000, 1_004, 50), false);
  assert.equal(needsRequote(1_000, 1_006, 50), true);
  assert.equal(needsRequote(1_000, 994, 50), true);
});

test("with no trade and no starting price it does not quote", async () => {
  const { maker, calls } = await makeMaker();
  await maker.runCycle();
  assert.deepEqual(calls.placed, []);
});

test("the starting price is used until the market has a trade", async () => {
  const { maker, calls } = await makeMaker({ initialPrice: 1_000 });
  await maker.runCycle();
  assert.deepEqual(calls.placed.map((c) => [c.direction, Math.round(c.price)]), [["ASK", 1_010], ["BID", 990]]);
});

test("the last trade between other users sets the reference", async () => {
  await addTrade("2000");
  const { maker, calls } = await makeMaker({ initialPrice: 1_000 });
  await maker.runCycle();
  assert.deepEqual(calls.placed.map((c) => [c.direction, Math.round(c.price)]), [["ASK", 2_020], ["BID", 1_980]]);
});

test("a trade where the bot was the seller does not move the price it quotes from", async () => {
  const { maker, calls } = await makeMaker();
  await addTrade("1010", { seller: maker.lockHash });
  await maker.runCycle();
  assert.deepEqual(calls.placed.map((c) => [c.direction, Math.round(c.price)]), [["ASK", 1_010], ["BID", 990]]);
});

test("a side that already has a live quote is left alone, the other side is filled", async () => {
  await addTrade("1000");
  const { maker, calls } = await makeMaker();
  await addQuote(maker.lockHash, "ASK", "1010");
  await maker.runCycle();
  assert.deepEqual(calls.placed.map((c) => c.direction), ["BID"]);
  assert.deepEqual(calls.cancelled, []);
});

test("a drifted live quote is cancelled, but one being settled is not", async () => {
  await addTrade("1000");
  const { maker, calls } = await makeMaker();
  const stale = await addQuote(maker.lockHash, "ASK", "1100");
  await addQuote(maker.lockHash, "BID", "900", "RESERVED");
  await maker.runCycle();
  assert.deepEqual(calls.cancelled, [stale]);
  assert.deepEqual(calls.placed, []); // the cancelled quote still counts until it is indexed as spent
});

test("other wallets' orders are ignored", async () => {
  await addTrade("1000");
  const { maker, calls } = await makeMaker();
  await addQuote(`0x${"99".repeat(32)}`, "ASK", "1010");
  await maker.runCycle();
  assert.deepEqual(calls.placed.map((c) => c.direction), ["ASK", "BID"]);
});

test("a quote that was just sent is not placed twice before it is indexed", async () => {
  await addTrade("1000");
  const { maker, calls } = await makeMaker();
  Object.assign(maker, {
    place: async (direction: string, price: number) => {
      calls.placed.push({ direction, price });
      (maker as any).sent.set(`0x${calls.placed.length}`, { direction, at: Date.now() });
    },
  });
  await maker.runCycle();
  await maker.runCycle();
  assert.deepEqual(calls.placed.map((c) => c.direction), ["ASK", "BID"]);
});

test("the matcher never settles the liquidity wallet against itself, but still matches it with others", () => {
  const owner = `0x${"aa".repeat(32)}`;
  const order = (id: string, direction: "BID" | "ASK", who: string, blockNumber: string) => ({
    _id: id, direction, ownerLockHash: who, orderVersion: 2, marketConfigHash: `0x${"77".repeat(32)}`,
    remainingBase: "100", remainingAmount: "100", priceNum: "50", priceDen: "1", pricePerToken: "50",
    minFill: "1", blockNumber, txIndex: "0",
  }) as unknown as OrderDoc;

  const bot = Object.create(DexOrderBot.prototype) as DexOrderBot;
  Object.assign(bot, { config: { dexOrderLockScript: config.dexOrderLockScript } });
  bot.setNoSelfTradeOwner(owner);

  assert.equal(bot.findMatches([order("buy", "BID", owner, "1"), order("sell", "ASK", owner, "2")]).length, 0);

  const other = `0x${"bb".repeat(32)}`;
  const pairs = bot.findMatches([order("buy", "BID", other, "1"), order("sell", "ASK", owner, "2")]);
  assert.equal(pairs.length, 1);
});

test("the wallet exists only when a valid key is configured and it is not switched off", () => {
  assert.equal(parseLiquidityConfig({}), undefined);
  assert.equal(parseLiquidityConfig({ LIQUIDITY_BOT_PRIVATE_KEY: KEY, LIQUIDITY_BOT_ENABLED: "false" }), undefined);
  assert.throws(() => parseLiquidityConfig({ LIQUIDITY_BOT_PRIVATE_KEY: "not-a-key" }), /64 hex/);
  const parsed = parseLiquidityConfig({ LIQUIDITY_BOT_PRIVATE_KEY: KEY, LIQUIDITY_SPREAD_BPS: "250" });
  assert.equal(parsed?.spreadBps, 250);
  assert.equal(parsed?.orderSize, 100n);
  assert.equal(parsed?.minCkbReserve, 200n * 100_000_000n);
});

test("skew shifts both quotes toward the side the wallet is short of", () => {
  assert.equal(skewedCenter(1000, 0.5, 100), 1000);
  assert.equal(skewedCenter(1000, 0, 100), 1010); // all CKB: pay more, so users' sells fill the bid
  assert.equal(skewedCenter(1000, 1, 100), 990); // all tokens: ask less, so users' buys fill the ask
  assert.equal(skewedCenter(1000, 0, 0), 1000); // off
  assert.equal(skewedCenter(1000, 7, 100), 990); // out-of-range shares are clamped
});

test("the skewed centre is what the quotes are placed around", async () => {
  await addTrade("1000");
  const { maker, calls } = await makeMaker({ skewBps: 100 });
  Object.assign(maker, { tokenShare: async () => 0 });
  await maker.runCycle();
  assert.deepEqual(calls.placed.map((c) => [c.direction, Math.round(c.price)]), [["ASK", 1020], ["BID", 1000]]);
});

test("a quote is depleted once it falls below the configured share of its size", () => {
  assert.equal(isDepleted(49n, 100n, 50), true);
  assert.equal(isDepleted(50n, 100n, 50), false);
  assert.equal(isDepleted(100n, 100n, 50), false);
  assert.equal(isDepleted(1n, 100n, 0), false); // off
  assert.equal(isDepleted(1n, 0n, 50), false); // unknown original size
});

test("a mostly filled live quote is replaced, but only once per cooldown", async () => {
  await addTrade("1000");
  const { maker, calls } = await makeMaker();
  const partly = await addQuote(maker.lockHash, "ASK", "1010", "LIVE", undefined, { initialBase: "100", remainingBase: "30" });
  await addQuote(maker.lockHash, "BID", "990", "LIVE", undefined, { initialBase: "100", remainingBase: "100" });
  await maker.runCycle();
  assert.deepEqual(calls.cancelled, [partly]);

  (maker as any).cancelling.clear(); // pretend the cancel was never indexed
  await maker.runCycle();
  assert.deepEqual(calls.cancelled, [partly], "the cooldown stops a second cancel straight away");
});

test("a partly filled quote that is being settled is not replaced", async () => {
  await addTrade("1000");
  const { maker, calls } = await makeMaker();
  await addQuote(maker.lockHash, "ASK", "1010", "RESERVED", undefined, { initialBase: "100", remainingBase: "10" });
  await maker.runCycle();
  assert.deepEqual(calls.cancelled, []);
});

test("the new settings default to off-safe values and reject nonsense", () => {
  const base = { LIQUIDITY_BOT_PRIVATE_KEY: KEY };
  const defaults = parseLiquidityConfig(base);
  assert.equal(defaults?.dryRun, false);
  assert.equal(defaults?.skewBps, 0);
  assert.equal(defaults?.refillBelowPct, 100);
  assert.equal(defaults?.refillCooldownMs, 60_000);
  const custom = parseLiquidityConfig({ ...base, LIQUIDITY_DRY_RUN: "true", LIQUIDITY_SKEW_BPS: "40", LIQUIDITY_REFILL_BELOW_PCT: "0" });
  assert.equal(custom?.dryRun, true);
  assert.equal(custom?.skewBps, 40);
  assert.equal(custom?.refillBelowPct, 0); // 0 really means off
  assert.throws(() => parseLiquidityConfig({ ...base, LIQUIDITY_REFILL_BELOW_PCT: "150" }), /between 0 and 100/);
  assert.throws(() => parseLiquidityConfig({ ...base, LIQUIDITY_SKEW_BPS: "-1" }), /non-negative/);
});

