// Runs the bot's real poll cycle against a real MongoDB replica set and a simulated CKB chain.
// The simulation enforces spent inputs, pool conflicts and cell capacity, but runs no on-chain scripts.
import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { ccc } from "@ckb-ccc/core";

import DexOrderBot from "./index.js";
import OrderModel from "../models/order.js";
import TradeModel from "../models/trade.js";
import IngestionEventModel from "../models/ingestion-event.js";
import ChainCheckpointModel from "../models/checkpoint.js";
import { CkbChainReader, registerChainVerification } from "../services/chain-verifier.js";
import { encodeDexV2Order, type DexV2MarketConfig, type DexV2Order } from "../utils/dex-v2-codec.js";
import { getDeployment, getAssetType } from "../../../shared/deployment.mjs";
import type { Config, Hex } from "../types/index.js";

const CKB = 100_000_000n;
const DEPTH = 10;
const RUN_BLOCKS = DEPTH + 1; // enough new blocks to bury a transaction past the confirmation depth

const deployment = getDeployment("testnet");
const marketHash = deployment.market!.marketHash as Hex;
const dexLock = {
  codeHash: deployment.dex.codeHash as Hex,
  hashType: deployment.dex.hashType as "data2",
  args: "0x" as Hex,
};
const tokenType = ccc.Script.from(getAssetType(deployment, deployment.assets[0].id));
const tokenHash = tokenType.hash() as Hex;

const walletLock = (n: number) => ccc.Script.from({
  codeHash: `0x${"ab".repeat(32)}`, hashType: "type", args: `0x${n.toString(16).padStart(40, "0")}`,
});
const treasuryLock = walletLock(0xfee);
const market: DexV2MarketConfig = {
  admin: walletLock(0xad).hash() as Hex,
  treasury: treasuryLock.hash() as Hex,
  base: tokenHash,
  quote: `0x${"00".repeat(32)}` as Hex,
  makerBps: 10,
  takerBps: 20,
  lotSize: 1n,
  minOrder: 1n,
  maxOrder: 1_000_000_000_000n,
  tickNum: 1n,
  tickDen: 1n,
  status: 0,
};

const tokenData = (amount: bigint) => ccc.hexFrom(ccc.numLeToBytes(amount, 16)) as Hex;
const keyOf = (outPoint: ccc.OutPointLike) => {
  const { txHash, index } = ccc.OutPoint.from(outPoint);
  return `${txHash}:${index}`;
};
const blockHashOf = (n: bigint) => `0x${(n + 1n).toString(16).padStart(64, "0")}` as Hex;

interface ChainTx {
  transaction: ccc.Transaction;
  status: "pending" | "committed" | "rejected";
  blockNumber?: bigint;
  blockHash?: Hex;
  txIndex?: bigint;
}

/** The part of a CKB node the bot and chain verification use. */
class SimulatedChain {
  readonly addressPrefix = "ckt";
  tip = 100n;
  private readonly txs = new Map<string, ChainTx>();
  private readonly cells = new Map<string, { cell: ccc.Cell; block?: bigint; spentBy?: Hex }>();
  private pool: Hex[] = [];
  private seeds = 0;

  /** Every transaction the bot sent, in order. */
  readonly sent: ccc.Transaction[] = [];

  /** Mines `count` blocks; pending transactions all go into the first one. */
  mine(count = 1): void {
    for (let i = 0; i < count; i++) {
      this.tip++;
      this.pool.forEach((hash, position) => this.commit(hash, position));
      this.pool = [];
    }
  }

  /** Drops a pending transaction, as a node that rejects it would. */
  reject(txHash: Hex): void {
    this.pool = this.pool.filter((hash) => hash !== txHash);
    this.txs.get(txHash)!.status = "rejected";
  }

  /** A confirmed wallet cell, used to fund orders and cancellations. */
  fund(lock: ccc.Script): ccc.OutPoint {
    const outPoint = ccc.OutPoint.from({ txHash: `0x${"f0".repeat(28)}${(++this.seeds).toString(16).padStart(8, "0")}`, index: 0 });
    const cell = ccc.Cell.from({ outPoint, cellOutput: { lock, capacity: 100_000n * CKB }, outputData: "0x" });
    this.cells.set(keyOf(outPoint), { cell, block: 0n });
    return outPoint;
  }

  /** Adds a transaction to the pool without the checks applied to the bot's own transactions. */
  add(tx: ccc.Transaction): Hex {
    const hash = tx.hash() as Hex;
    this.txs.set(hash, { transaction: tx, status: "pending" });
    this.pool.push(hash);
    return hash;
  }

  async sendTransaction(like: ccc.TransactionLike): Promise<Hex> {
    const tx = ccc.Transaction.from(like);
    const claimed = new Set(this.pool.flatMap(
      (hash) => this.txs.get(hash)!.transaction.inputs.map((input) => keyOf(input.previousOutput))));
    let inputCapacity = 0n;
    for (const input of tx.inputs) {
      const entry = this.cells.get(keyOf(input.previousOutput));
      if (!entry || entry.spentBy) throw new Error("TransactionFailedToResolve: Resolve failed Dead(OutPoint)");
      if (claimed.has(keyOf(input.previousOutput))) throw new Error("PoolRejectedRBF: conflicting transaction");
      inputCapacity += entry.cell.cellOutput.capacity;
    }
    let outputCapacity = 0n;
    tx.outputs.forEach((output, i) => {
      const minimum = ccc.CellOutput.from({ lock: output.lock, type: output.type }, tx.outputsData[i]).capacity;
      assert.ok(output.capacity >= minimum, `output ${i} holds less capacity than it occupies`);
      outputCapacity += output.capacity;
    });
    assert.ok(inputCapacity > outputCapacity, "transaction pays no network fee");
    this.sent.push(tx);
    return this.add(tx);
  }

  private commit(hash: Hex, position: number): void {
    const entry = this.txs.get(hash)!;
    Object.assign(entry, {
      status: "committed", blockNumber: this.tip, blockHash: blockHashOf(this.tip), txIndex: BigInt(position),
    });
    for (const input of entry.transaction.inputs) this.cells.get(keyOf(input.previousOutput))!.spentBy = hash;
    entry.transaction.outputs.forEach((cellOutput, index) => {
      const outPoint = ccc.OutPoint.from({ txHash: hash, index });
      const cell = ccc.Cell.from({ outPoint, cellOutput, outputData: entry.transaction.outputsData[index] });
      this.cells.set(keyOf(outPoint), { cell, block: this.tip });
    });
  }

  async getTip() { return this.tip; }
  async getTransaction(txHash: Hex) { return this.txs.get(txHash); }
  async getTransactionNoCache(txHash: Hex) { return this.txs.get(txHash); }
  async getHeaderByNumberNoCache(n: ccc.NumLike) {
    const number = ccc.numFrom(n);
    return number <= this.tip ? { hash: blockHashOf(number) } : undefined;
  }
  async getCell(outPoint: ccc.OutPointLike) { return this.cells.get(keyOf(outPoint))?.cell; }
  async getCellLive(outPoint: ccc.OutPointLike) {
    const entry = this.cells.get(keyOf(outPoint));
    return entry && !entry.spentBy ? entry.cell : undefined;
  }

  async *findCells(searchKey: any) {
    const [from, to] = searchKey.filter.blockRange as [bigint, bigint];
    for (const { cell, block, spentBy } of [...this.cells.values()]) {
      const { lock } = cell.cellOutput;
      if (spentBy || block === undefined || block < from || block >= to) continue;
      if (lock.codeHash === searchKey.script.codeHash && lock.hashType === searchKey.script.hashType) yield cell;
    }
  }

  async *findTransactionsByLock(lock: ccc.ScriptLike) {
    const wanted = ccc.Script.from(lock).hash();
    for (const [txHash, entry] of this.txs) {
      if (entry.status !== "committed") continue;
      const spends = entry.transaction.inputs.some(
        (input) => this.cells.get(keyOf(input.previousOutput))?.cell.cellOutput.lock.hash() === wanted);
      if (spends) yield { txHash: txHash as Hex, isInput: true };
    }
  }
}

let replSet: MongoMemoryReplSet;
let chain: SimulatedChain;
let bot: DexOrderBot;
let nonces = 0;
let failures: unknown[][] = [];
const original = { info: console.info, warn: console.warn, error: console.error };

before(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri("ckb-dex-bot-flow"));
  await Promise.all([OrderModel.init(), TradeModel.init(), IngestionEventModel.init(), ChainCheckpointModel.init()]);
});

after(async () => {
  Object.assign(console, original);
  registerChainVerification(undefined);
  await mongoose.disconnect();
  await replSet.stop();
});

beforeEach(async () => {
  await Promise.all([OrderModel, TradeModel, IngestionEventModel, ChainCheckpointModel]
    .map((model: mongoose.Model<any>) => model.deleteMany({})));
  failures = [];
  console.info = console.warn = () => {};
  console.error = (...args: unknown[]) => {
    if (!String(args[0]).includes("[MONGOOSE] Warning")) failures.push(args); // library deprecation notices
  };

  chain = new SimulatedChain();
  registerChainVerification({
    chain: new CkbChainReader(chain as unknown as ccc.Client),
    dexLock,
    confirmationDepth: DEPTH,
    supportedAssetHashes: new Set([tokenHash]),
  });
  const config: Config = {
    mongodbUrl: "", ckbRpcUrl: "http://127.0.0.1:8114", ckbNetwork: "testnet", enviroment: "development",
    dexOrderLockScript: dexLock, internalBotToken: "test", confirmationDepth: DEPTH, port: 0, apiVersion: 1,
  };
  bot = new DexOrderBot(config, 3_600_000);
  // Only the node and the checks that read live deployment cells are replaced.
  Object.assign(bot, {
    client: chain,
    init: async () => {},
    resolveMarketConfig: async () => ({
      config: market, treasuryLock, cellDep: { outPoint: { txHash: `0x${"cd".repeat(32)}`, index: 0 }, depType: "code" },
    }),
  });
});

/** One scan cycle then one match cycle, in a fixed order. Fails on any logged error. */
async function runCycle(): Promise<void> {
  await bot.runScanCycle();
  await bot.runMatchCycle();
  assert.deepEqual(failures.map((args) => args.map(String).join(" ")), []);
}

interface Placed {
  id: string;
  maker: ccc.Script;
  outPoint: ccc.OutPoint;
}

/** A maker's wallet publishing a V2 order. It is unconfirmed until the next block is mined. */
function placeOrder(side: "BUY" | "SELL", amount: bigint, price: bigint, wallet: number, minFill = 1n): Placed {
  const maker = walletLock(wallet);
  const quote = amount * price;
  const feeReserve = quote / 100n + 1n;
  const costBudget = 500n * CKB;
  const order: DexV2Order = {
    side, kind: "LIMIT", owner: maker.hash() as Hex, market: marketHash,
    nonce: `0x${(++nonces).toString(16).padStart(64, "0")}` as Hex,
    priceNum: price, priceDen: 1n, initialBase: amount, remainingBase: amount,
    remainingOffer: side === "BUY" ? quote : amount,
    feeReserve: side === "BUY" ? feeReserve : 0n,
    costBudget, maxNetworkFee: 10_000_000n, maxRefundFee: 5_000_000n, refundAfter: 0n, minFill,
  };
  const tx = ccc.Transaction.from({
    inputs: [{ previousOutput: chain.fund(maker) }],
    outputs: [{
      lock: { ...dexLock, args: encodeDexV2Order(order) },
      type: side === "SELL" ? tokenType : undefined,
      capacity: 2_000n * CKB + (side === "BUY" ? quote + feeReserve : 0n),
    }],
    outputsData: [side === "SELL" ? tokenData(amount) : "0x"],
  });
  const txHash = chain.add(tx);
  return { id: `${txHash}:0`, maker, outPoint: ccc.OutPoint.from({ txHash, index: 0 }) };
}

const sell = (amount: bigint, price: bigint, wallet: number) => placeOrder("SELL", amount, price, wallet);
const buy = (amount: bigint, price: bigint, wallet: number) => placeOrder("BUY", amount, price, wallet);

const statusOf = async (...orders: Placed[]) => Promise.all(
  orders.map(async (order) => (await OrderModel.findById(order.id).lean())?.status));

const tradeRows = async () => (await TradeModel.find().lean())
  .map((trade) => ({
    buy: `${trade.buyOrderOutPoint.txHash}:${trade.buyOrderOutPoint.index}`,
    sell: `${trade.sellOrderOutPoint.txHash}:${trade.sellOrderOutPoint.index}`,
    amount: trade.tokenAmount,
    price: trade.price,
  }))
  .sort((a, b) => a.price.localeCompare(b.price) || a.sell.localeCompare(b.sell));

const spentBy = (tx: ccc.Transaction) => tx.inputs.map((input) => keyOf(input.previousOutput));

test("an order is only picked up once it is buried deep enough", async () => {
  const order = sell(100n, 50n, 1);
  chain.mine(DEPTH);
  await runCycle();
  assert.equal(await OrderModel.countDocuments(), 0);

  chain.mine();
  await runCycle();
  assert.deepEqual(await statusOf(order), ["LIVE"]);
});

test("orders whose prices do not cross stay open", async () => {
  const ask = sell(100n, 60n, 1);
  const bid = buy(100n, 55n, 2);
  chain.mine(RUN_BLOCKS);
  await runCycle();

  assert.equal(chain.sent.length, 0);
  assert.deepEqual(await statusOf(ask, bid), ["LIVE", "LIVE"]);
});

test("one buy fills several sells at once, and the leftover keeps trading", async () => {
  const first = sell(300n, 50n, 1);
  const second = sell(300n, 51n, 2);
  const third = sell(400n, 52n, 3);
  chain.mine();
  const taker = buy(800n, 55n, 4);
  chain.mine(RUN_BLOCKS);

  await runCycle();
  assert.equal(chain.sent.length, 1);
  assert.deepEqual(spentBy(chain.sent[0]), [taker.id, first.id, second.id, third.id]);
  assert.deepEqual(await statusOf(taker, first, second, third), Array(4).fill("PENDING"));

  // Nothing is sent twice or called filled while the settlement is unconfirmed.
  await runCycle();
  chain.mine();
  await runCycle();
  assert.equal(chain.sent.length, 1);
  assert.deepEqual(await statusOf(taker, first, second, third), Array(4).fill("PENDING"));
  assert.equal(await TradeModel.countDocuments(), 0);

  chain.mine(DEPTH);
  await runCycle();
  assert.deepEqual(await statusOf(taker, first, second, third), Array(4).fill("FILLED"));
  assert.deepEqual(await tradeRows(), [
    { buy: taker.id, sell: first.id, amount: "300", price: "50" },
    { buy: taker.id, sell: second.id, amount: "300", price: "51" },
    { buy: taker.id, sell: third.id, amount: "200", price: "52" },
  ]);

  // The third seller's unsold 200 tokens come back as a new open order that can trade again.
  const [leftover] = await OrderModel.find({ status: "LIVE" }).lean();
  assert.equal(leftover.remainingBase, "200");
  assert.equal(leftover.ownerLockHash, third.maker.hash());

  const next = buy(200n, 52n, 5);
  chain.mine(RUN_BLOCKS);
  await runCycle();
  assert.deepEqual(spentBy(chain.sent[1]), [next.id, leftover._id]);

  chain.mine(RUN_BLOCKS);
  await runCycle();
  assert.deepEqual(await statusOf(next), ["FILLED"]);
  assert.equal(await OrderModel.countDocuments({ status: "LIVE" }), 0);
  assert.equal(await TradeModel.countDocuments(), 4);
});

test("a large sell serves waiting buyers one confirmed leftover at a time", async () => {
  const large = sell(500n, 50n, 1);
  const buyers = [buy(200n, 55n, 2), buy(300n, 54n, 3)];
  chain.mine(RUN_BLOCKS);

  await runCycle();
  assert.deepEqual(spentBy(chain.sent[0]), [buyers[0].id, large.id]);
  assert.equal(chain.sent.length, 1);

  chain.mine(RUN_BLOCKS);
  await runCycle();
  assert.equal(chain.sent.length, 2);

  chain.mine(RUN_BLOCKS);
  await runCycle();
  assert.deepEqual(await statusOf(large, ...buyers), ["FILLED", "FILLED", "FILLED"]);
  assert.deepEqual((await tradeRows()).map((row) => row.amount).sort(), ["200", "300"]);
});

test("a waiting buyer sets the price when a cheaper seller arrives", async () => {
  const bid = buy(100n, 60n, 1);
  chain.mine();
  const ask = sell(100n, 50n, 2);
  chain.mine(RUN_BLOCKS);
  await runCycle();
  chain.mine(RUN_BLOCKS);
  await runCycle();

  assert.deepEqual(await tradeRows(), [{ buy: bid.id, sell: ask.id, amount: "100", price: "60" }]);
});

test("a waiting seller sets the price when a higher bidder arrives", async () => {
  const ask = sell(100n, 50n, 1);
  chain.mine();
  const bid = buy(100n, 60n, 2);
  chain.mine(RUN_BLOCKS);
  await runCycle();
  chain.mine(RUN_BLOCKS);
  await runCycle();

  assert.deepEqual(await tradeRows(), [{ buy: bid.id, sell: ask.id, amount: "100", price: "50" }]);
});

test("an order cancelled by its owner leaves the book and is not matched", async () => {
  const ask = sell(100n, 50n, 1);
  chain.mine(RUN_BLOCKS);
  await runCycle();

  chain.add(ccc.Transaction.from({
    inputs: [{ previousOutput: ask.outPoint }, { previousOutput: chain.fund(ask.maker) }],
    outputs: [{ lock: ask.maker, capacity: 100n * CKB }],
    outputsData: ["0x"],
  }));
  const bid = buy(100n, 55n, 2);
  chain.mine(RUN_BLOCKS);
  await runCycle();

  assert.deepEqual(await statusOf(ask, bid), ["CANCELED", "LIVE"]);
  assert.equal(chain.sent.length, 0);
  assert.equal(await TradeModel.countDocuments(), 0);
});

test("a rejected settlement releases its orders, and the retry is recorded once confirmed", async () => {
  const ask = sell(100n, 50n, 1);
  const bid = buy(100n, 55n, 2);
  chain.mine(RUN_BLOCKS);
  await runCycle();

  chain.reject(chain.sent[0].hash() as Hex);
  await runCycle(); // releases the orders and sends the match again
  assert.equal(chain.sent.length, 2);

  chain.mine(RUN_BLOCKS);
  await runCycle();
  await runCycle();
  assert.deepEqual(await statusOf(ask, bid), ["FILLED", "FILLED"]);
  assert.equal(await TradeModel.countDocuments(), 1);
});
