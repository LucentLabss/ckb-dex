// Tests V2 smart contract order decoding, partial fill matching, and V2 trade settlement in DexOrderBot.
import test from "node:test";
import assert from "node:assert/strict";
import { ccc } from "@ckb-ccc/core";

import DexOrderBot, { type OrderDoc } from "./index.js";
import {
  encodeDexV2Order,
  encodeDexV2MarketConfig,
  type DexV2Order,
  type DexV2MarketConfig,
} from "../utils/dex-v2-codec.js";
import { Hex, Script } from "../types/index.js";

const CKB = 100_000_000n;
const DUMMY_HASH_1 = ("0x" + "11".repeat(32)) as Hex;
const DUMMY_HASH_2 = ("0x" + "22".repeat(32)) as Hex;
const DUMMY_HASH_3 = ("0x" + "33".repeat(32)) as Hex;
const DUMMY_HASH_4 = ("0x" + "44".repeat(32)) as Hex;
const MARKET_CONFIG_HASH = ("0x" + "77".repeat(32)) as Hex;
const treasuryLock = ccc.Script.from({ codeHash: DUMMY_HASH_2, hashType: "type", args: "0x02" });

const dummyLockScript: Script = {
  codeHash: ("0x" + "aa".repeat(32)) as Hex,
  hashType: "data2",
  args: "0x",
};

const mockMarketConfig: DexV2MarketConfig = {
  admin: DUMMY_HASH_1,
  treasury: treasuryLock.hash(),
  base: DUMMY_HASH_3,
  quote: "0x" + "00".repeat(32) as Hex, // native CKB
  makerBps: 10,
  takerBps: 20,
  lotSize: 100n,
  minOrder: 100n,
  maxOrder: 1_000_000n,
  tickNum: 1n,
  tickDen: 1n,
  status: 0,
};

function bareBot(overrides: Record<string, unknown> = {}) {
  const bot = Object.create(DexOrderBot.prototype) as DexOrderBot;
  Object.assign(bot, {
    config: {
      dexOrderLockScript: dummyLockScript,
    },
    ...overrides,
  });
  return bot;
}

test("deserializeLockScriptAndArgs decodes a 243-byte V2 order correctly", () => {
  const v2Order: DexV2Order = {
    side: "BUY",
    kind: "LIMIT",
    owner: DUMMY_HASH_1,
    market: MARKET_CONFIG_HASH,
    nonce: DUMMY_HASH_2,
    priceNum: 50n,
    priceDen: 1n,
    initialBase: 1000n,
    remainingBase: 800n,
    remainingOffer: 40_000n,
    feeReserve: 80n,
    costBudget: 500_0000_0000n,
    maxNetworkFee: 10_000_000n,
    maxRefundFee: 5_000_000n,
    refundAfter: 1_800_000_000n,
    minFill: 100n,
  };

  const encodedArgs = encodeDexV2Order(v2Order);
  const bot = bareBot();

  const decoded = bot.deserializeLockScriptAndArgs({
    codeHash: dummyLockScript.codeHash,
    hashType: dummyLockScript.hashType,
    args: encodedArgs,
  });

  assert.equal(decoded.orderVersion, 2);
  assert.equal(decoded.direction, "BID");
  assert.equal(decoded.makerLockHash, DUMMY_HASH_1);
  assert.equal(decoded.marketConfigHash, MARKET_CONFIG_HASH);
  assert.equal(decoded.tokenAmount, 800n);
  assert.equal(decoded.pricePerToken, 50n);
  assert.equal(decoded.feeReserve, 80n);
  assert.equal(decoded.costBudget, 500_0000_0000n);
  assert.equal(decoded.refundAfter, 1_800_000_000n);
  assert.equal(decoded.minFill, 100n);
});

test("findMatches supports V2 partial fill matching", () => {
  const bot = bareBot();

  const buyOrder = {
    _id: "v2-buy-1",
    direction: "BID",
    orderVersion: 2,
    marketConfigHash: MARKET_CONFIG_HASH,
    remainingBase: "1000",
    remainingAmount: "1000",
    priceNum: "50",
    priceDen: "1",
    pricePerToken: "50",
    minFill: "100",
    blockNumber: "1",
    txIndex: "0",
  } as unknown as OrderDoc;

  const sellOrder = {
    _id: "v2-sell-1",
    direction: "ASK",
    orderVersion: 2,
    marketConfigHash: MARKET_CONFIG_HASH,
    remainingBase: "400", // Sell only has 400, but buy wants 1000
    remainingAmount: "400",
    priceNum: "50",
    priceDen: "1",
    pricePerToken: "50",
    minFill: "100",
    blockNumber: "2",
    txIndex: "0",
  } as unknown as OrderDoc;

  const matches = bot.findMatches([buyOrder, sellOrder]);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].buy._id, "v2-buy-1");
  assert.equal(matches[0].sell._id, "v2-sell-1");
});

test("findMatches supports V2 price crossing (buy price >= sell price)", () => {
  const bot = bareBot();

  const aggressiveBuy = {
    _id: "v2-buy-aggr",
    direction: "BID",
    orderVersion: 2,
    marketConfigHash: MARKET_CONFIG_HASH,
    remainingBase: "500",
    remainingAmount: "500",
    priceNum: "60", // Buyer is willing to pay 60
    priceDen: "1",
    pricePerToken: "60",
    minFill: "100",
    blockNumber: "1",
    txIndex: "0",
  } as unknown as OrderDoc;

  const cheapSell = {
    _id: "v2-sell-cheap",
    direction: "ASK",
    orderVersion: 2,
    marketConfigHash: MARKET_CONFIG_HASH,
    remainingBase: "500",
    remainingAmount: "500",
    priceNum: "50", // Seller only asks 50
    priceDen: "1",
    pricePerToken: "50",
    minFill: "100",
    blockNumber: "2",
    txIndex: "0",
  } as unknown as OrderDoc;

  const matches = bot.findMatches([aggressiveBuy, cheapSell]);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].buy._id, "v2-buy-aggr");
  assert.equal(matches[0].sell._id, "v2-sell-cheap");
});

test("findMatches rejects V2 orders that do not cross price or meet minFill", () => {
  const bot = bareBot();

  const lowBuy = {
    _id: "v2-buy-low",
    direction: "BID",
    orderVersion: 2,
    marketConfigHash: MARKET_CONFIG_HASH,
    remainingBase: "500",
    remainingAmount: "500",
    priceNum: "45", // Buyer only offers 45
    priceDen: "1",
    pricePerToken: "45",
    minFill: "100",
    blockNumber: "1",
    txIndex: "0",
  } as unknown as OrderDoc;

  const highSell = {
    _id: "v2-sell-high",
    direction: "ASK",
    orderVersion: 2,
    marketConfigHash: MARKET_CONFIG_HASH,
    remainingBase: "500",
    remainingAmount: "500",
    priceNum: "50", // Seller wants 50
    priceDen: "1",
    pricePerToken: "50",
    minFill: "100",
    blockNumber: "2",
    txIndex: "0",
  } as unknown as OrderDoc;

  // Price does not cross
  const noMatches = bot.findMatches([lowBuy, highSell]);
  assert.equal(noMatches.length, 0);

  // Remaining fill below minFill
  const largeMinFillBuy = {
    ...lowBuy,
    priceNum: "50",
    minFill: "600", // requires at least 600
  } as unknown as OrderDoc;

  const minFillRejected = bot.findMatches([largeMinFillBuy, highSell]);
  assert.equal(minFillRejected.length, 0);
});

test("executeV2Trade builds and submits a V2 settlement transaction", async () => {
  const v2BuyOrder: DexV2Order = {
    side: "BUY",
    kind: "LIMIT",
    owner: DUMMY_HASH_1,
    market: MARKET_CONFIG_HASH,
    nonce: DUMMY_HASH_2,
    priceNum: 50n,
    priceDen: 1n,
    initialBase: 500n,
    remainingBase: 500n,
    remainingOffer: 25_000n,
    feeReserve: 50n,
    costBudget: 50_000_000_000n,
    maxNetworkFee: 10_000_000n,
    maxRefundFee: 5_000_000n,
    refundAfter: 1_800_000_000n,
    minFill: 100n,
  };

  const v2SellOrder: DexV2Order = {
    side: "SELL",
    kind: "LIMIT",
    owner: DUMMY_HASH_4,
    market: MARKET_CONFIG_HASH,
    nonce: ("0x" + "b".repeat(64)) as Hex,
    priceNum: 50n,
    priceDen: 1n,
    initialBase: 500n,
    remainingBase: 500n,
    remainingOffer: 500n,
    feeReserve: 0n,
    costBudget: 50_000_000_000n,
    maxNetworkFee: 10_000_000n,
    maxRefundFee: 5_000_000n,
    refundAfter: 1_800_000_000n,
    minFill: 100n,
  };

  const buyDoc = {
    _id: "buy-v2",
    direction: "BID",
    orderVersion: 2,
    marketConfigHash: MARKET_CONFIG_HASH,
    ownerLockHash: DUMMY_HASH_1,
    ownerLock: { codeHash: DUMMY_HASH_1, hashType: "type", args: "0x01" },
    lockScript: { codeHash: dummyLockScript.codeHash, hashType: "data2", args: encodeDexV2Order(v2BuyOrder) },
    outPoint: { txHash: ("0x" + "1".repeat(64)) as Hex, index: "0" },
    capacity: (100n * CKB).toString(),
    remainingAmount: "500",
    pricePerToken: "50",
    blockNumber: "100",
  } as unknown as OrderDoc;

  const sellDoc = {
    _id: "sell-v2",
    direction: "ASK",
    orderVersion: 2,
    marketConfigHash: MARKET_CONFIG_HASH,
    ownerLockHash: DUMMY_HASH_4,
    ownerLock: { codeHash: DUMMY_HASH_4, hashType: "type", args: "0x02" },
    lockScript: { codeHash: dummyLockScript.codeHash, hashType: "data2", args: encodeDexV2Order(v2SellOrder) },
    outPoint: { txHash: ("0x" + "2".repeat(64)) as Hex, index: "0" },
    capacity: (100n * CKB).toString(),
    cellData: "0x",
    remainingAmount: "500",
    pricePerToken: "50",
    blockNumber: "101",
  } as unknown as OrderDoc;

  const submittedTxs: ccc.Transaction[] = [];
  const dexCellDep: ccc.CellDepLike = {
    outPoint: { txHash: ("0x" + "aa".repeat(32)) as Hex, index: 0 },
    depType: "code",
  };
  const xudtCellDep: ccc.CellDepLike = {
    outPoint: { txHash: ("0x" + "bb".repeat(32)) as Hex, index: 0 },
    depType: "code",
  };
  const marketConfigCellDep: ccc.CellDepLike = {
    outPoint: { txHash: ("0x" + "cc".repeat(32)) as Hex, index: 0 },
    depType: "code",
  };

  const bot = bareBot({
    dexCellDeps: [dexCellDep],
    xudtCellDeps: [xudtCellDep],
    resolveMarketConfig: async () => ({ config: mockMarketConfig, cellDep: marketConfigCellDep, treasuryLock }),
    reserve: async (id: string) => (id === "buy-v2" ? buyDoc : sellDoc),
    checkOrderLiveness: async () => true,
    submit: async (tx: ccc.Transaction) => {
      submittedTxs.push(tx);
      return ("0x" + "ff".repeat(32)) as Hex;
    },
    ingestionService: {
      ingest: async () => ({ status: "APPLIED" }),
    },
  });

  const txHash = await bot.executeTrade(buyDoc, sellDoc);
  assert.equal(txHash, "0x" + "ff".repeat(32));
  assert.equal(submittedTxs.length, 1);

  const tx = submittedTxs[0];
  assert.equal(tx.inputs.length, 2);
  // Contains outputs for payouts, treasury output, etc.
  assert.ok(tx.outputs.length >= 3);
  // Cell deps include dexCellDep, marketConfigCellDep, and xudtCellDeps
  assert.ok(tx.cellDeps.length >= 3);
  assert.ok(tx.outputs.some((output) => output.lock.hash() === mockMarketConfig.treasury));
});

test("findMatches ignores V2 orders with insufficient cost budget (< 31 CKB)", () => {
  const bot = bareBot();

  const underfundedSell = {
    _id: "v2-sell-underfunded",
    direction: "ASK",
    orderVersion: 2,
    marketConfigHash: MARKET_CONFIG_HASH,
    remainingBase: "500",
    remainingAmount: "500",
    priceNum: "50",
    priceDen: "1",
    pricePerToken: "50",
    costBudget: (100_000_000n).toString(), // 1 CKB (insufficient for ~30.5 CKB share)
    minFill: "100",
    blockNumber: "1",
    txIndex: "0",
  } as unknown as OrderDoc;

  const validSell = {
    _id: "v2-sell-valid",
    direction: "ASK",
    orderVersion: 2,
    marketConfigHash: MARKET_CONFIG_HASH,
    remainingBase: "500",
    remainingAmount: "500",
    priceNum: "50",
    priceDen: "1",
    pricePerToken: "50",
    costBudget: (100n * 100_000_000n).toString(), // 100 CKB
    minFill: "100",
    blockNumber: "2",
    txIndex: "0",
  } as unknown as OrderDoc;

  const validBuy = {
    _id: "v2-buy-valid",
    direction: "BID",
    orderVersion: 2,
    marketConfigHash: MARKET_CONFIG_HASH,
    remainingBase: "500",
    remainingAmount: "500",
    priceNum: "50",
    priceDen: "1",
    pricePerToken: "50",
    costBudget: (100n * 100_000_000n).toString(), // 100 CKB
    minFill: "100",
    blockNumber: "3",
    txIndex: "0",
  } as unknown as OrderDoc;

  const matches = bot.findMatches([underfundedSell, validSell, validBuy]);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].buy._id, "v2-buy-valid");
  assert.equal(matches[0].sell._id, "v2-sell-valid");
});

function v2Doc(id: string, direction: "BID" | "ASK", base: number, price: number, block: number, extra: Record<string, unknown> = {}) {
  return {
    _id: id, direction, orderVersion: 2, marketConfigHash: MARKET_CONFIG_HASH,
    remainingBase: String(base), remainingAmount: String(base),
    priceNum: String(price), priceDen: "1", pricePerToken: String(price),
    minFill: "100", blockNumber: String(block), txIndex: "0",
    ...extra,
  } as unknown as OrderDoc;
}

const legs = (bot: DexOrderBot, orders: OrderDoc[]) =>
  bot.findMatches(orders).map(({ buy, sell, moreSells = [] }) => [buy._id, sell, ...moreSells].map((o) => typeof o === "string" ? o : o!._id));

test("findMatches fills one buy from several resting sells, best price first", () => {
  const orders = [
    v2Doc("s52", "ASK", 400, 52, 3), v2Doc("s50", "ASK", 300, 50, 2), v2Doc("s51", "ASK", 300, 51, 1),
    v2Doc("s53", "ASK", 400, 53, 4), v2Doc("buy", "BID", 800, 55, 10),
  ];
  // s52 is only partly needed; s53 is left over.
  assert.deepEqual(legs(bareBot(), orders), [["buy", "s50", "s51", "s52"]]);
});

test("findMatches stops a batch at the price limit and at a sell newer than the buy", () => {
  const priced = [v2Doc("a", "ASK", 200, 50, 1), v2Doc("b", "ASK", 200, 60, 2), v2Doc("buy", "BID", 800, 55, 10)];
  assert.deepEqual(legs(bareBot(), priced), [["buy", "a"]]);

  const newer = [
    v2Doc("a", "ASK", 200, 50, 1), v2Doc("newer", "ASK", 200, 51, 11),
    v2Doc("c", "ASK", 200, 52, 2), v2Doc("buy", "BID", 800, 55, 10),
  ];
  assert.deepEqual(legs(bareBot(), newer), [["buy", "a"]]);
});

test("findMatches caps a batch at the contract limit and gives leftover sells to the next buy", () => {
  const sells = Array.from({ length: 18 }, (_, i) => v2Doc(`s${i}`, "ASK", 100, 50, i + 1));
  const matches = legs(bareBot(), [...sells, v2Doc("big", "BID", 5000, 55, 100), v2Doc("next", "BID", 5000, 54, 101)]);
  assert.deepEqual(matches.map((match) => [match[0], match.length - 1]), [["big", 15], ["next", 3]]);
});

test("findMatches lets a buy that cannot partially fill batch only up to a full fill", () => {
  const sells = [v2Doc("a", "ASK", 400, 50, 1), v2Doc("b", "ASK", 400, 50, 2)];
  const tight = { capacity: "1" };
  assert.deepEqual(legs(bareBot(), [...sells, v2Doc("buy", "BID", 800, 55, 10, tight)]), [["buy", "a", "b"]]);
  assert.deepEqual(legs(bareBot(), [...sells, v2Doc("buy", "BID", 900, 55, 10, tight)]), []);
});

test("a failed batch penalizes no order and retries the buy one sell at a time", async () => {
  const orders = [v2Doc("a", "ASK", 400, 50, 1), v2Doc("b", "ASK", 400, 50, 2), v2Doc("buy", "BID", 800, 55, 10)];
  const attempts: string[][] = [];
  const bot = bareBot({
    _pendingPairOrders: orders,
    executeTrade: async (...legs: OrderDoc[]) => { attempts.push(legs.map((o) => o._id!)); throw new Error("rejected"); },
  });
  await (bot as any).matchPendingOrders();
  await (bot as any).matchPendingOrders();
  assert.deepEqual(attempts, [["buy", "a", "b"], ["buy", "a"]]);
});

test("a buy that can only be filled by a batch retries the batch after a growing delay", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const orders = [
    v2Doc("a", "ASK", 400, 50, 1), v2Doc("b", "ASK", 400, 50, 2),
    v2Doc("buy", "BID", 800, 55, 10, { capacity: "1" }),
  ];
  const attempts: string[][] = [];
  const bot = bareBot({
    _pendingPairOrders: orders,
    executeTrade: async (...legs: OrderDoc[]) => { attempts.push(legs.map((o) => o._id!)); throw new Error("rejected"); },
  });
  const tickAfter = async (ms: number) => {
    t.mock.timers.tick(ms);
    await (bot as any).matchPendingOrders();
    return attempts.length;
  };

  assert.equal(await tickAfter(0), 1);
  assert.equal(await tickAfter(4_999), 1); // still backing off
  assert.equal(await tickAfter(1), 2);
  assert.equal(await tickAfter(9_999), 2); // the second delay is twice as long
  assert.equal(await tickAfter(1), 3);
  assert.deepEqual(attempts, Array(3).fill(["buy", "a", "b"]));
});

const sellLegs = (bot: DexOrderBot, orders: OrderDoc[]) =>
  bot.findMatches(orders).map(({ buy, sell, moreBuys = [] }) => [sell._id, buy, ...moreBuys].map((o) => typeof o === "string" ? o : o!._id));

test("findMatches fills one sell from several resting buys, highest price first", () => {
  const orders = [
    v2Doc("b51", "BID", 400, 51, 3),
    v2Doc("b55", "BID", 300, 55, 2),
    v2Doc("b53", "BID", 300, 53, 1),
    v2Doc("b49", "BID", 400, 49, 4),
    v2Doc("sell", "ASK", 800, 50, 10),
  ];
  assert.deepEqual(sellLegs(bareBot(), orders), [["sell", "b55", "b53", "b51"]]);
});

test("findMatches caps sell batch at 15 buys and stops at price limit or newer buy", () => {
  const buys = Array.from({ length: 18 }, (_, i) => v2Doc(`b${i}`, "BID", 100, 55, i + 1));
  const matches = sellLegs(bareBot(), [...buys, v2Doc("bigSell", "ASK", 5000, 50, 100), v2Doc("nextSell", "ASK", 5000, 51, 101)]);
  assert.deepEqual(matches.map((match) => [match[0], match.length - 1]), [["bigSell", 15], ["nextSell", 3]]);

  const newer = [
    v2Doc("b1", "BID", 200, 55, 1),
    v2Doc("bNewer", "BID", 200, 54, 11),
    v2Doc("b3", "BID", 200, 53, 2),
    v2Doc("sell", "ASK", 800, 50, 10),
  ];
  assert.deepEqual(sellLegs(bareBot(), newer), [["sell", "b1"]]);
});

test("findMatches allows a capacity-exhausted resting buy to batch newer sells for a full fill", () => {
  const tightBuy = v2Doc("buy", "BID", 500, 55, 10, { capacity: "1" });
  const newerSells = [
    v2Doc("s1", "ASK", 250, 50, 20),
    v2Doc("s2", "ASK", 250, 52, 21),
  ];
  assert.deepEqual(legs(bareBot(), [tightBuy, ...newerSells]), [["buy", "s1", "s2"]]);
});

test("findMatches rejects a BUY with only 80 CKB spare capacity from partial fills (needs >= 142 CKB xUDT payout)", () => {
  // 284 (order) + 100 (costBudget) + 100 (offer) + 1 (feeReserve) + 80 (spare < 142) = 565 CKB
  const tightBuy = v2Doc("buy", "BID", 500, 55, 10, {
    capacity: (565n * CKB).toString(),
    costBudget: (100n * CKB).toString(),
    remainingOffer: (100n * CKB).toString(),
    feeReserve: (1n * CKB).toString(),
  });
  const smallSell = v2Doc("s1", "ASK", 250, 50, 1);
  assert.deepEqual(legs(bareBot(), [tightBuy, smallSell]), []);
});

test("findMatches batches small BUYs so a tight SELL can reach payout cell capacity or full fill", () => {
  // Sell cell at exact minimum (no payout buffer): 369 + 100 = 469 CKB.
  // Each small BUY only offers 35 CKB (< 61 CKB), so single partial fails,
  // but batching two BUYs gives 70 CKB >= 61 CKB payout cell!
  const tightSell = v2Doc("sell", "ASK", 500, 100_000_000, 10, {
    capacity: (469n * CKB).toString(),
    costBudget: (100n * CKB).toString(),
    minFill: "1",
  });
  const b1 = v2Doc("b1", "BID", 35, 100_000_000, 20, { minFill: "1" }); // 35 CKB
  assert.deepEqual(sellLegs(bareBot(), [tightSell, b1]), []);

  const b2 = v2Doc("b2", "BID", 35, 100_000_000, 21, { minFill: "1" }); // +35 CKB = 70 CKB
  assert.deepEqual(sellLegs(bareBot(), [tightSell, b1, b2]), [["sell", "b1", "b2"]]);
});

test("findMatches checks taker minFill across the whole batch rather than rejecting smaller individual legs", () => {
  const bigBuy = v2Doc("buy", "BID", 500, 55, 10, { minFill: "300" });
  const s1 = v2Doc("s1", "ASK", 150, 50, 1, { minFill: "100" });
  const s2 = v2Doc("s2", "ASK", 200, 51, 2, { minFill: "100" });
  assert.deepEqual(legs(bareBot(), [bigBuy, s1, s2]), [["buy", "s1", "s2"]]);
});
