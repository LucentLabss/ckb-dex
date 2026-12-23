// Indexes DEX order cells, matches compatible bid/ask pairs, and submits settlement transactions.
import { ccc } from "@ckb-ccc/core";
import type { HydratedDocumentFromSchema } from "mongoose";
import Order, { OrderSchema } from "../models/order.js";
import ChainCheckpoint from "../models/checkpoint.js";
import { Config, Hex, Script, HashType } from "../types/index.js";
import type { BotEvent } from "../schemas/bot-events.js";
import AppError from "../services/error.js";
import { EventIngestionService } from "../services/event-ingestion.js";
import { RealtimeBroadcaster } from "../services/realtime.js";
import { executionPrice } from "../services/event-verification.js";
import { toBuffer, toHex } from "../utils/index.js";
import { getDeployment, getAssetType, createDeploymentClient, verifyDeployment, assertDexConfiguration } from "../../../shared/deployment.mjs";
import { MatchHealth, ORDER_QUARANTINE_MS } from "./match-health.js";
import { allocateSettlementCapacity } from "../../../shared/settlement-capacity.mjs";

export type OrderDoc = HydratedDocumentFromSchema<typeof OrderSchema>;

export interface OrderMatch {
  buy: OrderDoc;
  /** The best-priority sell. */
  sell: OrderDoc;
  /** V2 only: further sells filled by the same buy in the same transaction, best price first. */
  moreSells?: OrderDoc[];
  /** V2 only: further buys filled by the same sell in the same transaction, best price first. */
  moreBuys?: OrderDoc[];
}

export { decodeDexOrderArgs } from "../utils/dex-order-args.js";
export type { DecodedDexOrderArgs } from "../utils/dex-order-args.js";
import { decodeDexOrderArgs, type DecodedDexOrderArgs } from "../utils/dex-order-args.js";
import {
  ORDER_ARGS_LEN,
  decodeDexV2Order,
  decodeDexV2MarketConfig,
  type DexV2Order,
  type DexV2MarketConfig,
  NATIVE_ASSET_HASH,
  MAX_ORDERS,
  BPS,
  ceilDiv,
} from "../utils/dex-v2-codec.js";
import { buildV2Settlement, buildV2TimedRefund, type SettlementInputOrder } from "../services/settlement-v2.js";

interface DexOrderBotTrait {
  readonly config: Config;
  readonly pollInterval: number;
  readonly pendingPairOrders: OrderDoc[];

  sort(orders: OrderDoc[]): OrderDoc[];
  deserializeLockScriptAndArgs(script: Script): DecodedDexOrderArgs;
  scanForPendingOrders(): Promise<OrderDoc[]>;
  checkOrderLiveness(order: OrderDoc): Promise<boolean>;
  markAsResolved(
    orderId: string,
    status: "FILLED" | "CANCELED",
    txHash?: Hex,
  ): Promise<void>;
  executeTrade(buyOrder: OrderDoc, sellOrder: OrderDoc, ...moreSells: OrderDoc[]): Promise<Hex>;
  retryFailSwaps(): Promise<void>;
}

const DEFAULT_POLL_INTERVAL_MS = 15_000;
/** Checkpoints kept, and how many are compared per tick when looking for the fork point. */
const CHECKPOINT_RETENTION = 500;
const CHECKPOINT_WINDOW = 50;
const MAX_MATCHES_PER_TICK = 10;
/** Order cells whose liveness is checked at once; bounded to go easy on a public RPC node. */
const LIVENESS_BATCH_SIZE = 8;
/** One buy plus as many sells as the contract accepts in a settlement. */
const MAX_SELLS_PER_SETTLEMENT = MAX_ORDERS - 1;
const RESERVATION_TTL_MS = 5 * 60 * 1_000;
// Matches the fixed fee rate the UI uses for its own order transactions (see ui/src/lib/dex.ts).
const SETTLEMENT_FEE_RATE = 1_000n;
// Minimum cost budget required to cover an order's share of the V2 treasury cell (~30.5 CKB) + fee
export const MIN_V2_SETTLEMENT_COST_BUDGET = 31n * 100_000_000n;

export default class DexOrderBot implements DexOrderBotTrait {
  readonly config: Config;
  readonly pollInterval: number;

  private readonly client: ccc.Client;
  private readonly dexCellDeps: ccc.CellDepLike[];
  private readonly xudtCellDeps: ccc.CellDepLike[];
  private readonly supportedAssetHashes: Set<string>;
  private readonly v1Script?: { codeHash: Hex; hashType: HashType };
  private readonly v1CellDeps?: ccc.CellDepLike[];
  private readonly ingestionService = new EventIngestionService();

  private _pendingPairOrders: OrderDoc[] = [];
  private _health: MatchHealth | undefined;
  /** Lock hash of the liquidity wallet: its own buys and sells are never matched with each other. */
  private noSelfTradeOwner: string | undefined;
  private scanning = false;
  private matching = false;
  private scanVerified = false;
  private pollTimers: ReturnType<typeof setInterval>[] = [];
  private _stateLock: Promise<unknown> | undefined;

  constructor(config: Config, pollInterval: number = config.botPollInterval ?? DEFAULT_POLL_INTERVAL_MS) {
    this.config = config;
    this.pollInterval = pollInterval;

    const deployment = getDeployment(config.ckbNetwork);
    assertDexConfiguration(deployment, config.dexOrderLockScript);
    this.client = createDeploymentClient(ccc, deployment, config.ckbRpcUrl);
    this.dexCellDeps = deployment.dex.cellDeps.map(({ cellDep }) => cellDep);
    this.xudtCellDeps = deployment.knownScripts.XUdt.cellDeps.map(({ cellDep }) => cellDep);
    if (deployment.knownScripts.DexOrderLockV1) {
      this.v1Script = {
        codeHash: deployment.knownScripts.DexOrderLockV1.codeHash as Hex,
        hashType: deployment.knownScripts.DexOrderLockV1.hashType as HashType,
      };
      this.v1CellDeps = deployment.knownScripts.DexOrderLockV1.cellDeps.map(({ cellDep }) => cellDep);
    }
    this.supportedAssetHashes = new Set(deployment.assets.map((asset) =>
      ccc.Script.from(getAssetType(deployment, asset.id)).hash()));
  }

  async resolveMarketConfig(marketHash: Hex): Promise<{
    config: DexV2MarketConfig;
    cellDep: ccc.CellDepLike;
    treasuryLock: ccc.Script;
  } | undefined> {
    const deployment = getDeployment(this.config.ckbNetwork);
    const market = deployment.market;
    if (!market || market.marketHash.toLowerCase() !== marketHash.toLowerCase()) return undefined;

    const type = ccc.Script.from(market.typeScript);
    const code = deployment.knownScripts.DexMarketConfig;
    if (type.hash() !== marketHash.toLowerCase() || type.hashType !== "data2"
        || type.codeHash !== code?.codeHash || type.hashType !== code.hashType) {
      throw new AppError(500, "Market type script conflicts with the deployment manifest");
    }
    if (!market.treasuryLockScript) {
      throw new AppError(500, "Missing treasury lock script in the deployment manifest");
    }
    const treasuryLock = ccc.Script.from(market.treasuryLockScript);

    const resolveLive = async (outPoint: ccc.OutPointLike) => {
      const live = await this.client.getCellLive(outPoint, true);
      if (!live) return undefined;
      if (live.cellOutput.type?.hash() !== type.hash()) {
        throw new AppError(400, "Market configuration cell has the wrong type script");
      }
      const config = decodeDexV2MarketConfig(live.outputData);
      if (live.cellOutput.lock.hash() !== config.admin) {
        throw new AppError(400, "Market configuration cell has the wrong admin lock");
      }
      if (treasuryLock.hash() !== config.treasury) {
        throw new AppError(400, "Treasury lock script does not match the live market configuration; update the manifest");
      }
      return { config, cellDep: { outPoint, depType: "code" as const }, treasuryLock };
    };

    // The manifest outpoint is a hint: an admin update spends it but preserves the type script.
    const current = await resolveLive(market.cellDep.outPoint);
    if (current) return current;
    for await (const cell of this.client.findCellsOnChain({
      script: type,
      scriptType: "type",
      scriptSearchMode: "exact",
      withData: true,
    })) {
      const resolved = await resolveLive(cell.outPoint);
      if (resolved) return resolved;
    }
    return undefined;
  }

  async init(): Promise<void> {
    await verifyDeployment(ccc, this.client, getDeployment(this.config.ckbNetwork));
  }

  /** Stops the given wallet's buys from being settled against its own sells (wash trades). */
  setNoSelfTradeOwner(ownerLockHash: string | undefined): void {
    this.noSelfTradeOwner = ownerLockHash?.toLowerCase();
  }

  private isSelfTrade(a: OrderDoc, b: OrderDoc): boolean {
    const owner = a.ownerLockHash?.toLowerCase();
    return owner !== undefined && owner === this.noSelfTradeOwner && owner === b.ownerLockHash?.toLowerCase();
  }

  get pendingPairOrders(): OrderDoc[] {
    return this._pendingPairOrders;
  }

  /**
   * Starts two independent poll loops, so slow liveness checks or settlements never delay
   * picking up new orders.
   */
  start(): void {
    if (this.pollTimers.length > 0) return;

    for (const cycle of [() => this.runScanCycle(), () => this.runMatchCycle()]) {
      void cycle();
      this.pollTimers.push(setInterval(cycle, this.pollInterval));
    }
  }

  stop(): void {
    this.pollTimers.forEach((timer) => clearInterval(timer));
    this.pollTimers = [];
  }

  /**
   * Reorg check -> scan for new orders. Both move the scan cursor, so they stay sequential
   * in this one loop.
   */
  async runScanCycle(): Promise<void> {
    if (this.scanning) return;
    this.scanning = true;
    const started = Date.now();
    try {
      // The match cycle re-verifies every time; scanning only needs one success, to stay fast.
      if (!this.scanVerified) {
        await this.init();
        this.scanVerified = true;
      }
      await this.detectReorg();
      const found = await this.scanForPendingOrders();
      const ms = Date.now() - started;
      if (found.length > 0) console.info(`DexOrderBot indexed ${found.length} new order(s) (scan took ${ms}ms)`);
      else if (ms > 3_000) console.info(`DexOrderBot slow scan cycle: ${ms}ms`);
    } catch (err) {
      console.error("DexOrderBot scan cycle failed:", err);
    } finally {
      this.scanning = false;
    }
  }

  /** Reconcile liveness -> sweep stale reservations -> refresh book -> match. */
  async runMatchCycle(): Promise<void> {
    // A slow cycle (RPC stalls, many orders) must not overlap the next one: two concurrent
    // cycles would race to reserve and settle the same orders.
    if (this.matching) return;
    this.matching = true;
    const started = Date.now();
    try {
      await this.exclusive(async () => {
        await this.init();
        await this.sweepTrackedOrders();
        await this.retryFailSwaps();
        await this.refundExpiredOrders();
        await this.refreshPendingPairOrders();
        await this.matchPendingOrders();
      });
      const ms = Date.now() - started;
      if (ms > 3_000) console.info(`DexOrderBot slow match cycle: ${ms}ms`);
    } catch (err) {
      console.error("DexOrderBot match cycle failed:", err);
    } finally {
      this.matching = false;
    }
  }

  /**
   * Runs `task` once every earlier exclusive task has finished. The match cycle and a reorg
   * rollback use it: the cycle rewrites order statuses from documents it read earlier, which
   * would undo a rollback applied halfway through it.
   */
  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const result = (this._stateLock ?? Promise.resolve()).then(task);
    this._stateLock = result.catch(() => {});
    return result;
  }

  /** Price-time priority: best ASK (lowest price) / best BID (highest price) first, ties broken by chain order. */
  sort(orders: OrderDoc[]): OrderDoc[] {
    return [...orders].sort((a, b) => {
      if (a.direction !== b.direction) {
        return a.direction === "ASK" ? -1 : 1;
      }

      const priceA = BigInt(a.pricePerToken.toString());
      const priceB = BigInt(b.pricePerToken.toString());
      const priceDelta = a.direction === "ASK" ? priceA - priceB : priceB - priceA;
      if (priceDelta !== 0n) return priceDelta < 0n ? -1 : 1;

      if (a.blockNumber !== b.blockNumber) {
        return BigInt(a.blockNumber) < BigInt(b.blockNumber) ? -1 : 1;
      }
      if (a.txIndex !== b.txIndex) {
        return BigInt(a.txIndex) < BigInt(b.txIndex) ? -1 : 1;
      }
      return 0;
    });
  }

  deserializeLockScriptAndArgs(script: Script): DecodedDexOrderArgs {
    const isV2 =
      script.codeHash === this.config.dexOrderLockScript.codeHash &&
      script.hashType === this.config.dexOrderLockScript.hashType;
    const isV1 =
      this.v1Script &&
      script.codeHash === this.v1Script.codeHash &&
      script.hashType === this.v1Script.hashType;

    if (!isV2 && !isV1) {
      throw new AppError(400, "script is not the configured DEX order lock script");
    }

    const buf = toBuffer(script.args);
    if (buf.length === ORDER_ARGS_LEN) {
      const v2 = decodeDexV2Order(buf);
      const deployment = getDeployment(this.config?.ckbNetwork ?? "testnet");
      const marketBase =
        deployment?.market?.marketHash.toLowerCase() === v2.market.toLowerCase()
          ? deployment.market.config.base
          : v2.market;
      return {
        makerLockHash: v2.owner,
        direction: v2.side === "BUY" ? "BID" : "ASK",
        udtTypeHash: (marketBase ?? v2.market) as Hex,
        tokenAmount: v2.remainingBase,
        pricePerToken: v2.priceNum,
        orderVersion: 2,
        marketConfigHash: v2.market,
        priceNum: v2.priceNum,
        priceDen: v2.priceDen,
        feeReserve: v2.feeReserve,
        costBudget: v2.costBudget,
        maxNetworkFee: v2.maxNetworkFee,
        maxRefundFee: v2.maxRefundFee,
        refundAfter: v2.refundAfter,
        minFill: v2.minFill,
      };
    }

    return decodeDexOrderArgs(script.args);
  }

  /**
   * Scans on-chain for new DEX order cells since the last scanned block, verifies each
   * one's claimed maker against the transaction that funded it, and indexes it in Mongo.
   */
  async scanForPendingOrders(): Promise<OrderDoc[]> {
    const tip = await this.client.getTip();
    // Only blocks buried `confirmationDepth` deep are indexed, so shallow reorgs never reach the DB.
    const safeTip = tip - BigInt(this.config.confirmationDepth);
    if (safeTip < 0n) return [];

    const fromBlock = await this.resolveScanCursor();
    if (fromBlock > safeTip) return [];
    if (process.env.BOT_DEBUG) console.info(`DexOrderBot scanning blocks ${fromBlock}..${safeTip} (tip ${tip})`);

    // Pin the end block's hash before scanning; if it changes mid-scan the range is unreliable.
    const endHash = (await this.client.getHeaderByNumberNoCache(safeTip))?.hash as Hex | undefined;
    if (!endHash) return [];

    const dexLockTemplate: Script = {
      codeHash: this.config.dexOrderLockScript.codeHash,
      hashType: this.config.dexOrderLockScript.hashType,
      args: "0x",
    };

    const discovered: OrderDoc[] = [];

    // `findCells`'s public type omits `blockRange`, though it's forwarded to the indexer -
    // type via the wider key so it isn't flagged as an excess property on the literal.
    const searchKey: ccc.ClientIndexerSearchKeyLike = {
      script: dexLockTemplate,
      scriptType: "lock",
      scriptSearchMode: "prefix",
      filter: { blockRange: [fromBlock, safeTip + 1n] },
      withData: true,
    };

    for await (const cell of this.client.findCells(searchKey, "asc")) {
      const order = await this.indexOrderCell(cell);
      if (order) discovered.push(order);
    }

    if (this.v1Script && this.v1Script.codeHash !== this.config.dexOrderLockScript.codeHash) {
      const v1SearchKey: ccc.ClientIndexerSearchKeyLike = {
        script: {
          codeHash: this.v1Script.codeHash,
          hashType: this.v1Script.hashType,
          args: "0x",
        },
        scriptType: "lock",
        scriptSearchMode: "prefix",
        filter: { blockRange: [fromBlock, safeTip + 1n] },
        withData: true,
      };

      for await (const cell of this.client.findCells(v1SearchKey, "asc")) {
        const order = await this.indexOrderCell(cell);
        if (order) discovered.push(order);
      }
    }

    const endHashAfter = (await this.client.getHeaderByNumberNoCache(safeTip))?.hash;
    if (endHashAfter !== endHash) return discovered; // reorged mid-scan: leave the cursor, rescan next tick

    await this.saveCheckpoint(safeTip, endHash);
    return discovered;
  }

  /** Records the scanned block's hash (the persisted cursor) and trims history beyond the window. */
  private async saveCheckpoint(blockNumber: bigint, blockHash: Hex): Promise<void> {
    await ChainCheckpoint.updateOne(
      { blockNumber: Number(blockNumber) },
      { $set: { blockHash } },
      { upsert: true },
    );
    await ChainCheckpoint.deleteMany({ blockNumber: { $lt: Number(blockNumber) - CHECKPOINT_RETENTION } });
  }

  /**
   * Compares stored checkpoint hashes with the canonical chain. On a mismatch, tells the
   * backend to roll back everything above the last common block, then rewinds the cursor.
   */
  async detectReorg(): Promise<void> {
    const checkpoints = await ChainCheckpoint.find().sort({ blockNumber: -1 }).limit(CHECKPOINT_WINDOW).lean();
    if (checkpoints.length === 0) return;

    let ancestor: number | undefined;
    let evidence: { blockNumber: number; blockHash: string } | undefined;
    for (const checkpoint of checkpoints) {
      const canonical = (await this.client.getHeaderByNumberNoCache(checkpoint.blockNumber))?.hash;
      if (canonical === checkpoint.blockHash) {
        ancestor = checkpoint.blockNumber;
        break;
      }
      evidence = checkpoint;
    }
    if (!evidence) return; // newest checkpoint is still canonical

    // No common block inside the window: assume the fork point is just below its oldest entry.
    const oldest = checkpoints[checkpoints.length - 1].blockNumber;
    const ancestorBlock = ancestor ?? oldest - 1;

    // Waits for a running match cycle to finish, and holds off the next one.
    await this.exclusive(async () => {
      console.warn(`DexOrderBot detected a reorg: rolling back above block ${ancestorBlock}`);
      await this.ingestionService.ingest({
        schemaVersion: 1,
        eventId: `chain-reorg:${evidence.blockNumber}:${evidence.blockHash}`,
        occurredAt: new Date().toISOString(),
        eventType: "chain-reorg",
        revertedBlockNumber: evidence.blockNumber.toString(),
        revertedBlockHash: evidence.blockHash as Hex,
        ancestorBlockNumber: ancestorBlock.toString(),
        reason: "checkpoint block hash no longer canonical",
      } as BotEvent);

      // Rewind only after the backend accepted the rollback, so a failure retries from the same state.
      await ChainCheckpoint.deleteMany({ blockNumber: { $gt: ancestorBlock } });
    });
  }

  /** True if the order's cell is still unspent on-chain; reconciles DB state otherwise. */
  async checkOrderLiveness(order: OrderDoc): Promise<boolean> {
    const live = await this.client.getCellLive(order.outPoint!, false);
    if (live) return true;

    await this.reconcileSpentOrder(order);
    return false;
  }

  async markAsResolved(
    orderId: string,
    status: "FILLED" | "CANCELED",
    txHash?: Hex,
  ): Promise<void> {
    await Order.updateOne(
      { _id: orderId },
      {
        $set: {
          status,
          reservedUntil: null,
          pendingTxHash: txHash ?? null,
        },
      },
    );
  }

  /**
   * Builds and submits the settlement tx crossing one BUY against one matching SELL order.
   * No signer needed - the lock script has no signature check, only structural rules.
   */
  async executeTrade(buyOrder: OrderDoc, sellOrder: OrderDoc, ...moreOrders: OrderDoc[]): Promise<Hex> {
    if (buyOrder.orderVersion === 2 || sellOrder.orderVersion === 2) {
      return this.executeV2Trade(buyOrder, sellOrder, ...moreOrders);
    }
    if (moreOrders.length > 0) {
      throw new AppError(400, "V1 orders can only be settled one buy against one sell");
    }

    if (!this.supportedAssetHashes.has(buyOrder.xudtTypeHash as string)) {
      throw new AppError(400, "Token type is not listed in the deployment manifest");
    }
    if (buyOrder.direction !== "BID" || sellOrder.direction !== "ASK") {
      throw new AppError(400, "executeTrade requires a BID (buy) order and an ASK (sell) order");
    }
    if (
      buyOrder.xudtTypeHash !== sellOrder.xudtTypeHash ||
      buyOrder.remainingAmount !== sellOrder.remainingAmount ||
      buyOrder.pricePerToken.toString() !== sellOrder.pricePerToken.toString()
    ) {
      throw new AppError(400, "buy and sell orders do not share the same token, amount and price");
    }

    const sellCapacity = BigInt(sellOrder.capacity);
    const price = BigInt(sellOrder.pricePerToken.toString());

    const tx = ccc.Transaction.from({
      inputs: [
        {
          previousOutput: {
            txHash: buyOrder.outPoint!.txHash,
            index: buyOrder.outPoint!.index,
          },
          since: 0,
        },
        {
          previousOutput: {
            txHash: sellOrder.outPoint!.txHash,
            index: sellOrder.outPoint!.index,
          },
          since: 0,
        },
      ],
      outputs: [
        { capacity: sellCapacity + price, lock: sellOrder.ownerLock },
        { lock: buyOrder.ownerLock, type: sellOrder.typeScript },
      ],
      outputsData: ["0x", sellOrder.cellData as Hex],
    });

    // Include dependencies before measuring the final transaction size and fee.
    tx.addCellDeps(this.v1CellDeps?.length ? this.v1CellDeps : this.dexCellDeps);
    tx.addCellDeps(this.xudtCellDeps);
    const allocation = allocateSettlementCapacity({
      buyCapacity: BigInt(buyOrder.capacity),
      price,
      minimumTokenCapacity: tx.outputs[1].capacity,
      fee: tx.estimateFee(SETTLEMENT_FEE_RATE),
    });
    if (!allocation) {
      throw new AppError(
        409,
        `buy order ${buyOrder._id} does not carry enough capacity to cover price + its token cell + the network fee`,
        "INSUFFICIENT_BUY_CAPACITY",
      );
    }

    tx.outputs[1].capacity = allocation.tokenCapacity;

    const reservedBuy = await this.reserve(buyOrder._id!);
    if (!reservedBuy) {
      throw new AppError(409, `buy order ${buyOrder._id} is no longer LIVE`);
    }

    const reservedSell = await this.reserve(sellOrder._id!);
    if (!reservedSell) {
      await this.revertToLive(reservedBuy._id!);
      throw new AppError(409, `sell order ${sellOrder._id} is no longer LIVE`);
    }

    try {
      const [buyStillLive, sellStillLive] = await Promise.all([
        this.checkOrderLiveness(reservedBuy),
        this.checkOrderLiveness(reservedSell),
      ]);
      if (!buyStillLive || !sellStillLive) {
        throw new AppError(409, "one of the matched orders was already settled on-chain");
      }

      const txHash = await this.submit(tx);

      try {
        await this.ingestionService.ingest({
          schemaVersion: 1,
          eventId: `settlement-submitted:${txHash}`,
          occurredAt: new Date().toISOString(),
          eventType: "settlement-submitted",
          orderOutPoints: [
            { txHash: reservedBuy.outPoint!.txHash as Hex, index: reservedBuy.outPoint!.index.toString() },
            { txHash: reservedSell.outPoint!.txHash as Hex, index: reservedSell.outPoint!.index.toString() },
          ],
          settlementTxHash: txHash,
        } as BotEvent);
      } catch (ingestErr) {
        // The transaction is already in the pool: releasing the orders now would let the bot
        // build a competing settlement. Track it as pending so reconciliation resolves it.
        console.error(`settlement ${txHash} submitted but not recorded; tracking directly`, ingestErr);
        await Order.updateMany(
          { _id: { $in: [reservedBuy._id!, reservedSell._id!] } },
          { $set: { status: "PENDING", pendingTxHash: txHash, settlementTxHash: txHash } },
        );
      }

      return txHash;
    } catch (err) {
      await Promise.all([
        this.revertToLive(reservedBuy._id!),
        this.revertToLive(reservedSell._id!),
      ]);
      throw err;
    }
  }

  /**
   * Builds and submits a Smart Contract V2 settlement transaction with witness and treasury accounting.
   */
  async executeV2Trade(buyOrder: OrderDoc, sellOrder: OrderDoc, ...moreOrders: OrderDoc[]): Promise<Hex> {
    const allOrders = [buyOrder, sellOrder, ...moreOrders];
    const buyOrders = allOrders.filter((order) => order.direction === "BID");
    const sellOrders = allOrders.filter((order) => order.direction === "ASK");
    const marketHash = (buyOrder.marketConfigHash ?? sellOrder.marketConfigHash) as Hex;
    if (!marketHash) {
      throw new AppError(400, "V2 trade requires a market configuration hash");
    }
    if (buyOrders.length === 0 || sellOrders.length === 0 || (buyOrders.length > 1 && sellOrders.length > 1)) {
      throw new AppError(400, "executeTrade requires one taker matched against opposite-side maker order(s)");
    }

    const marketInfo = await this.resolveMarketConfig(marketHash);
    if (!marketInfo) {
      throw new AppError(400, `unable to resolve market configuration for ${marketHash}`);
    }

    const deployment = getDeployment(this.config.ckbNetwork ?? "testnet");
    let baseType: ccc.Script | undefined;
    if (marketInfo.config.base !== NATIVE_ASSET_HASH) {
      const typed = sellOrders.find((sell) => sell.typeScript) ?? buyOrders.find((buy) => buy.typeScript);
      if (typed?.typeScript) {
        baseType = ccc.Script.from(typed.typeScript);
      } else if (deployment?.assets) {
        for (const asset of deployment.assets) {
          const script = ccc.Script.from(getAssetType(deployment, asset.id));
          if (script.hash().toLowerCase() === marketInfo.config.base.toLowerCase()) {
            baseType = script;
            break;
          }
        }
      }
    }

    const toInput = (order: OrderDoc): SettlementInputOrder => ({
      order: this.toDexV2Order(order),
      outPoint: {
        txHash: order.outPoint!.txHash,
        index: Number(order.outPoint!.index),
      },
      cellCapacity: BigInt(order.capacity),
      ownerLock: order.ownerLock as ccc.ScriptLike,
      orderLock: order.lockScript as ccc.ScriptLike,
      typeScript: order.typeScript ? (order.typeScript as ccc.ScriptLike) : baseType,
      cellData: (order.cellData ?? "0x") as Hex,
    });

    const isSellTakerBatch = sellOrders.length === 1 && buyOrders.length > 1;
    const taker = isSellTakerBatch ? sellOrders[0] : buyOrders[0];
    const makers = isSellTakerBatch ? buyOrders : sellOrders;
    const takerIndex = isSellTakerBatch
      ? 0
      : sellOrders.length > 1 || this.isBuyTaker(buyOrders[0], sellOrders[0]) || !this.canBuyOrderPartialFill(buyOrders[0])
        ? 0
        : 1;

    const build = (includedMakers: OrderDoc[]) => buildV2Settlement({
      orders: [taker, ...includedMakers].map(toInput),
      takerIndex,
      market: marketInfo.config,
      treasuryLock: marketInfo.treasuryLock,
      dexOrderLock: this.config.dexOrderLockScript,
      dexOrderLockCellDep: this.dexCellDeps[0],
      marketConfigCellDep: marketInfo.cellDep,
      xudtCellDeps: this.xudtCellDeps,
    });

    // If one leg makes the batch unbuildable (capacity, budget), drop makers from the end until it
    // builds. The error of the single-maker build is the one the caller's failure handling sees.
    let included = makers;
    let settlement: ReturnType<typeof buildV2Settlement> | undefined;
    while (!settlement) {
      try {
        settlement = build(included);
      } catch (err) {
        if (included.length === 1) throw err;
        included = included.slice(0, -1);
      }
    }

    return this.submitSettlement([taker, ...included], settlement.tx);
  }

  private isBuyTaker(buy: OrderDoc, sell: OrderDoc): boolean {
    return BigInt(buy.blockNumber ?? 0) >= BigInt(sell.blockNumber ?? 0);
  }

  private isSellTaker(sell: OrderDoc, buy: OrderDoc): boolean {
    return BigInt(sell.blockNumber ?? 0) > BigInt(buy.blockNumber ?? 0);
  }

  /** Reserves every order, submits the settlement and records it; releases them all if it never reaches the pool. */
  private async submitSettlement(orders: OrderDoc[], tx: ccc.Transaction): Promise<Hex> {
    const reserved: OrderDoc[] = [];
    try {
      for (const order of orders) {
        const claimed = await this.reserve(order._id!);
        if (!claimed) {
          throw new AppError(409, `${order.direction === "BID" ? "buy" : "sell"} order ${order._id} is no longer LIVE`);
        }
        reserved.push(claimed);
      }

      const stillLive = await Promise.all(reserved.map((order) => this.checkOrderLiveness(order)));
      if (stillLive.includes(false)) {
        throw new AppError(409, "one of the matched orders was already settled on-chain");
      }

      const txHash = await this.submit(tx);

      try {
        await this.ingestionService.ingest({
          schemaVersion: 1,
          eventId: `settlement-submitted:${txHash}`,
          occurredAt: new Date().toISOString(),
          eventType: "settlement-submitted",
          orderOutPoints: reserved.map((order) => (
            { txHash: order.outPoint!.txHash as Hex, index: order.outPoint!.index.toString() }
          )),
          settlementTxHash: txHash,
        } as BotEvent);
      } catch (ingestErr) {
        // The transaction is already in the pool: releasing the orders now would let the bot
        // build a competing settlement. Track it as pending so reconciliation resolves it.
        console.error(`settlement ${txHash} submitted but not recorded; tracking directly`, ingestErr);
        await Order.updateMany(
          { _id: { $in: reserved.map((order) => order._id!) } },
          { $set: { status: "PENDING", pendingTxHash: txHash, settlementTxHash: txHash } },
        );
      }

      return txHash;
    } catch (err) {
      await Promise.all(reserved.map((order) => this.revertToLive(order._id!)));
      throw err;
    }
  }

  private toDexV2Order(order: OrderDoc): DexV2Order {
    if (order.lockScript?.args) {
      const buf = toBuffer(order.lockScript.args as Hex);
      if (buf.length === ORDER_ARGS_LEN) {
        return decodeDexV2Order(buf);
      }
    }
    return {
      side: order.direction === "BID" ? "BUY" : "SELL",
      kind: (order.kind as any) ?? "LIMIT",
      owner: (order.ownerLockHash ?? "0x") as Hex,
      market: (order.marketConfigHash ?? "0x") as Hex,
      nonce: ((order.clientNonce ?? "0x" + "00".repeat(32)) as Hex),
      priceNum: BigInt(order.priceNum ?? order.pricePerToken?.toString() ?? "0"),
      priceDen: BigInt(order.priceDen ?? "1"),
      initialBase: BigInt(order.initialBase ?? order.remainingAmount?.toString() ?? "0"),
      remainingBase: BigInt(order.remainingBase ?? order.remainingAmount?.toString() ?? "0"),
      remainingOffer: BigInt(order.remainingOffer ?? "0"),
      feeReserve: BigInt(order.feeReserve ?? "0"),
      costBudget: BigInt(order.costBudget ?? "50000000000"),
      maxNetworkFee: BigInt(order.maxNetworkFee ?? "10000000"),
      maxRefundFee: BigInt(order.maxRefundFee ?? "5000000"),
      refundAfter: BigInt(order.refundAfter ?? "0"),
      minFill: BigInt(order.minFill ?? "1"),
    };
  }


  /**
   * Sends the settlement, translating node rejections caused by other matchers racing us:
   * an identical tx already in the pool is success; a spent input or a conflicting pool tx
   * means someone else is settling these orders.
   */
  private async submit(tx: ccc.Transaction): Promise<Hex> {
    try {
      return await this.client.sendTransaction(tx);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/duplicat/i.test(message)) {
        return tx.hash() as Hex; // the same transaction is already pending: adopt it
      }
      if (/Dead|Unknown\(OutPoint|FailedToResolve|Resolve/i.test(message)) {
        throw new AppError(409, "a matched order cell was already spent on-chain", "ORDER_SPENT");
      }
      if (/RBF|conflict|PoolRejected/i.test(message)) {
        throw new AppError(409, "a competing settlement for these orders is already pending", "COMPETING_SETTLEMENT");
      }
      throw err;
    }
  }

  /**
   * Finds the first exact-match pair (same udtTypeHash + tokenAmount + price, one BUY and
   * one SELL) among `orders`, preferring the oldest order on each side within a match.
   */
  findMatch(orders: OrderDoc[]): OrderMatch | undefined {
    return this.findMatches(orders)[0];
  }

  /**
   * Every non-overlapping match pair, best priority first.
   * Handles V1 exact-matches and V2 partial-fill / price-crossing matches.
   * Quarantined orders and pairs in backoff are skipped, so a pair that keeps failing
   * never hides the other matches.
   */
  findMatches(orders: OrderDoc[], now: number = Date.now()): OrderMatch[] {
    const v1Orders: OrderDoc[] = [];
    const v2Orders: OrderDoc[] = [];

    for (const order of this.sort(orders)) {
      if (this.health.isOrderQuarantined(order._id!, now)) continue;
      if (order.orderVersion === 2 || (order.marketConfigHash && order.marketConfigHash !== "0x")) {
        const v2 = this.toDexV2Order(order);
        if (v2.costBudget < MIN_V2_SETTLEMENT_COST_BUDGET) {
          continue; // Order cannot settle under V2 rules (needs at least ~30.5 CKB for treasury share)
        }
        v2Orders.push(order);
      } else {
        v1Orders.push(order);
      }
    }

    const pairs: OrderMatch[] = [];

    // V1 matching (exact match on token, amount, and price)
    const groups = new Map<string, { buys: OrderDoc[]; sells: OrderDoc[] }>();
    for (const order of v1Orders) {
      const key = this.matchGroupKey(order);
      const bucket = groups.get(key) ?? { buys: [], sells: [] };
      (order.direction === "BID" ? bucket.buys : bucket.sells).push(order);
      groups.set(key, bucket);
    }
    for (const { buys, sells } of groups.values()) {
      const taken = new Set<string>();
      for (const buy of buys) {
        const sell = sells.find((candidate) =>
          !taken.has(candidate._id!) && !this.health.isPairBlocked(buy._id!, candidate._id!, now));
        if (!sell) continue;
        taken.add(sell._id!);
        pairs.push({ buy, sell });
      }
    }

    // V2 matching (partial fills and price-crossing)
    const v2Markets = new Map<string, { buys: OrderDoc[]; sells: OrderDoc[] }>();
    for (const order of v2Orders) {
      const key = (order.marketConfigHash ?? order.xudtTypeHash ?? "default").toLowerCase();
      const bucket = v2Markets.get(key) ?? { buys: [], sells: [] };
      (order.direction === "BID" ? bucket.buys : bucket.sells).push(order);
      v2Markets.set(key, bucket);
    }

    for (const { buys, sells } of v2Markets.values()) {
      const takenBuys = new Set<string>();
      const takenSells = new Set<string>();

      for (const buy of buys) {
        if (takenBuys.has(buy._id!) || this.health.isOrderBackedOff(buy._id!, now)) continue;
        const buyPriceNum = BigInt(buy.priceNum ?? buy.pricePerToken.toString());
        const buyPriceDen = BigInt(buy.priceDen ?? 1) || 1n;
        const buyRemaining = this.remainingBaseOf(buy);
        const buyMinFill = BigInt(buy.minFill ?? 1);

        for (const sell of sells) {
          if (
            takenSells.has(sell._id!) ||
            this.isSelfTrade(buy, sell) ||
            this.health.isOrderBackedOff(sell._id!, now) ||
            this.health.isPairBlocked(buy._id!, sell._id!, now)
          ) {
            continue;
          }

          const sellPriceNum = BigInt(sell.priceNum ?? sell.pricePerToken.toString());
          const sellPriceDen = BigInt(sell.priceDen ?? 1) || 1n;
          const sellRemaining = this.remainingBaseOf(sell);
          const sellMinFill = BigInt(sell.minFill ?? 1);

          // Price crossing check: buy.price >= sell.price (or market order)
          const isMarket = buy.kind === "MARKET" || sell.kind === "MARKET";
          const crossesPrice = isMarket || (buyPriceNum * sellPriceDen >= sellPriceNum * buyPriceDen);
          if (!crossesPrice) continue;

          const firstFill = buyRemaining < sellRemaining ? buyRemaining : sellRemaining;

          // Quote if first buy acts as maker (for SELL-taker path)
          const firstBuyQuote = (firstFill * buyPriceNum) / buyPriceDen;
          const firstBuyFee = (firstBuyQuote * 20n) / BPS;
          const sellNeedsBatchOrIsTaker =
            sellRemaining > buyRemaining &&
            (this.isSellTaker(sell, buy) || !this.canSellOrderPartialFill(sell, firstBuyQuote, firstBuyFee));

          if (sellNeedsBatchOrIsTaker) {
            if (buyRemaining > sellRemaining && buyRemaining > firstFill && !this.canBuyOrderPartialFill(buy)) {
              continue;
            }
            const moreBuys = this.collectMoreBuys(sell, buy, buys, takenBuys, now);
            const allBuys = [buy, ...moreBuys];
            let left = sellRemaining;
            let batchBase = 0n;
            let totalQuote = 0n;
            for (const leg of allBuys) {
              const bRem = this.remainingBaseOf(leg);
              const take = left < bRem ? left : bRem;
              const bNum = BigInt(leg.priceNum ?? leg.pricePerToken.toString());
              const bDen = BigInt(leg.priceDen ?? 1) || 1n;
              totalQuote += (take * bNum) / bDen;
              batchBase += take;
              left -= take;
            }

            const takerFill = sellRemaining < batchBase ? sellRemaining : batchBase;
            if (
              takerFill < sellMinFill &&
              (takerFill < sellRemaining || (sell.initialBase === undefined && sellMinFill > sellRemaining))
            ) {
              continue;
            }
            if (
              sellRemaining > batchBase &&
              !this.canSellOrderPartialFill(sell, totalQuote, (totalQuote * 20n) / BPS)
            ) {
              continue;
            }

            takenSells.add(sell._id!);
            for (const leg of allBuys) takenBuys.add(leg._id!);
            pairs.push(moreBuys.length > 0 ? { buy, sell, moreBuys } : { buy, sell });
            break;
          }

          // BUY-taker batch or 1-on-1 match
          if (
            firstFill < sellMinFill &&
            (firstFill < sellRemaining || (sell.initialBase === undefined && sellMinFill > sellRemaining))
          ) {
            continue;
          }

          const moreSells = this.collectMoreSells(buy, sell, sells, takenSells, now);
          const allSells = [sell, ...moreSells];
          let left = buyRemaining;
          let batchBase = 0n;
          let lastSellTake = 0n;
          let lastSell: OrderDoc = sell;
          for (const leg of allSells) {
            const sRem = this.remainingBaseOf(leg);
            const take = left < sRem ? left : sRem;
            batchBase += take;
            left -= take;
            lastSell = leg;
            lastSellTake = take;
          }

          const takerFill = buyRemaining < batchBase ? buyRemaining : batchBase;
          if (
            takerFill < buyMinFill &&
            (takerFill < buyRemaining || (buy.initialBase === undefined && buyMinFill > buyRemaining))
          ) {
            continue;
          }
          if (buyRemaining > batchBase && !this.canBuyOrderPartialFill(buy)) continue;

          const lastSellRem = this.remainingBaseOf(lastSell);
          if (lastSellTake < lastSellRem) {
            if (lastSellTake < BigInt(lastSell.minFill ?? 1)) continue;
            const lNum = BigInt(lastSell.priceNum ?? lastSell.pricePerToken.toString());
            const lDen = BigInt(lastSell.priceDen ?? 1) || 1n;
            const lQuote = ceilDiv(lastSellTake * lNum, lDen);
            const lFee = (lQuote * 20n) / BPS;
            if (!this.canSellOrderPartialFill(lastSell, lQuote, lFee)) continue;
          }

          takenBuys.add(buy._id!);
          for (const leg of allSells) takenSells.add(leg._id!);
          pairs.push(moreSells.length > 0 ? { buy, sell, moreSells } : { buy, sell });
          break; // proceed to next buy
        }
      }
    }

    return pairs;
  }

  /**
   * The sells, beyond the first, that can fill the rest of `buy` in the same settlement.
   * `sells` is in price-time order, so every leg but the last is consumed completely.
   */
  private collectMoreSells(
    buy: OrderDoc,
    first: OrderDoc,
    sells: OrderDoc[],
    taken: ReadonlySet<string>,
    now: number,
  ): OrderDoc[] {
    const buyCanPartial = this.canBuyOrderPartialFill(buy);
    // Normal path keeps price-time priority (only older/equal sells as makers).
    // If `buy` cannot partial fill (exhausted cushion), allow batching newer sells to reach a full fill.
    const canBeMaker = (sell: OrderDoc) =>
      sell.kind !== "MARKET" && (!buyCanPartial || this.isBuyTaker(buy, sell));
    if (!canBeMaker(first)) return [];
    // Falling back to single sells only helps a buy that can be partially filled.
    if (this.health.isBatchingDisabled(buy._id!, now) && buyCanPartial) return [];

    const buyPriceNum = BigInt(buy.priceNum ?? buy.pricePerToken.toString());
    const buyPriceDen = BigInt(buy.priceDen ?? 1) || 1n;
    const nonceOf = (order: OrderDoc) =>
      order.lockScript?.args ? this.toDexV2Order(order).nonce : order.clientNonce ?? undefined;
    // The contract rejects a settlement containing the same nonce twice.
    const nonces = new Set([nonceOf(buy), nonceOf(first)].filter(Boolean));

    const more: OrderDoc[] = [];
    let unfilled = this.remainingBaseOf(buy) - this.remainingBaseOf(first);

    for (const sell of sells.slice(sells.indexOf(first) + 1)) {
      if (unfilled <= 0n || more.length + 1 >= MAX_SELLS_PER_SETTLEMENT) break;
      if (taken.has(sell._id!) || this.isSelfTrade(buy, sell) || this.health.isOrderBackedOff(sell._id!, now) || this.health.isPairBlocked(buy._id!, sell._id!, now)) continue;

      const sellPriceNum = BigInt(sell.priceNum ?? sell.pricePerToken.toString());
      const sellPriceDen = BigInt(sell.priceDen ?? 1) || 1n;
      if (buy.kind !== "MARKET" && buyPriceNum * sellPriceDen < sellPriceNum * buyPriceDen) break; // later sells cost even more
      // Stop rather than skip when preserving strict time-priority on partial-capable buys.
      if (!canBeMaker(sell)) break;

      const sellRemaining = this.remainingBaseOf(sell);
      const fillBase = unfilled < sellRemaining ? unfilled : sellRemaining;
      if (fillBase < sellRemaining) {
        if (fillBase < BigInt(sell.minFill ?? 1)) continue;
        const legQuote = ceilDiv(fillBase * sellPriceNum, sellPriceDen);
        const legFee = (legQuote * 20n) / BPS;
        if (!this.canSellOrderPartialFill(sell, legQuote, legFee)) continue;
      }

      const nonce = nonceOf(sell);
      if (nonce) {
        if (nonces.has(nonce)) continue;
        nonces.add(nonce);
      }

      more.push(sell);
      unfilled -= fillBase;
    }

    return more;
  }

  /**
   * Symmetric to `collectMoreSells`: gathers resting BUY makers (highest bid first) to fill
   * a larger SELL order in one settlement, or to aggregate enough CKB proceeds for a SELL payout cell.
   */
  private collectMoreBuys(
    sell: OrderDoc,
    first: OrderDoc,
    buys: OrderDoc[],
    taken: ReadonlySet<string>,
    now: number,
  ): OrderDoc[] {
    const sellRemaining = this.remainingBaseOf(sell);
    const firstRemaining = this.remainingBaseOf(first);
    const firstFill = sellRemaining < firstRemaining ? sellRemaining : firstRemaining;
    const firstPriceNum = BigInt(first.priceNum ?? first.pricePerToken.toString());
    const firstPriceDen = BigInt(first.priceDen ?? 1) || 1n;
    const firstQuote = (firstFill * firstPriceNum) / firstPriceDen;
    const firstFee = (firstQuote * 20n) / BPS;
    const sellCanPartialOnFirst = this.canSellOrderPartialFill(sell, firstQuote, firstFee);

    // If `sell` cannot partial fill on the first buy alone (or is newer), batch crossing buys
    // so their combined proceeds reach payout capacity or a full fill.
    const canBeMaker = (buy: OrderDoc) =>
      buy.kind !== "MARKET" && (!sellCanPartialOnFirst || this.isSellTaker(sell, buy));
    if (!canBeMaker(first)) return [];
    if (this.health.isBatchingDisabled(sell._id!, now) && sellCanPartialOnFirst) return [];

    const sellPriceNum = BigInt(sell.priceNum ?? sell.pricePerToken.toString());
    const sellPriceDen = BigInt(sell.priceDen ?? 1) || 1n;
    const nonceOf = (order: OrderDoc) =>
      order.lockScript?.args ? this.toDexV2Order(order).nonce : order.clientNonce ?? undefined;
    const nonces = new Set([nonceOf(sell), nonceOf(first)].filter(Boolean));

    const more: OrderDoc[] = [];
    let unfilled = sellRemaining - firstRemaining;

    for (const buy of buys.slice(buys.indexOf(first) + 1)) {
      if (unfilled <= 0n || more.length + 1 >= MAX_SELLS_PER_SETTLEMENT) break;
      if (taken.has(buy._id!) || this.isSelfTrade(buy, sell) || this.health.isOrderBackedOff(buy._id!, now) || this.health.isPairBlocked(buy._id!, sell._id!, now)) continue;

      const buyPriceNum = BigInt(buy.priceNum ?? buy.pricePerToken.toString());
      const buyPriceDen = BigInt(buy.priceDen ?? 1) || 1n;
      if (sell.kind !== "MARKET" && buyPriceNum * sellPriceDen < sellPriceNum * buyPriceDen) break; // later buys bid even less
      if (!canBeMaker(buy)) break;

      const buyRemaining = this.remainingBaseOf(buy);
      const fillBase = unfilled < buyRemaining ? unfilled : buyRemaining;
      if (fillBase < buyRemaining && (fillBase < BigInt(buy.minFill ?? 1) || !this.canBuyOrderPartialFill(buy))) {
        continue;
      }

      const nonce = nonceOf(buy);
      if (nonce) {
        if (nonces.has(nonce)) continue;
        nonces.add(nonce);
      }

      more.push(buy);
      unfilled -= fillBase;
    }

    return more;
  }

  private remainingBaseOf(order: OrderDoc): bigint {
    return BigInt(order.remainingBase ?? order.remainingAmount.toString());
  }

  private get health(): MatchHealth {
    return (this._health ??= new MatchHealth());
  }

  private canBuyOrderPartialFill(buy: OrderDoc): boolean {
    if (buy.capacity === undefined || buy.capacity === null) {
      return true;
    }
    const capacity = BigInt(buy.capacity);
    const offer = BigInt(buy.remainingOffer ?? buy.remainingAmount ?? 0);
    const costBudget = BigInt(buy.costBudget ?? 100n * 100_000_000n);
    const feeReserve = BigInt(buy.feeReserve ?? 0n);

    const orderOccupied =
      buy.lockScript?.codeHash && buy.lockScript?.args
        ? ccc.CellOutput.from({ lock: buy.lockScript as ccc.ScriptLike }, "0x").capacity
        : 284_0000_0000n;

    let baseType: ccc.ScriptLike | undefined = buy.typeScript as ccc.ScriptLike | undefined;
    if (!baseType) {
      try {
        const deployment = getDeployment(this.config?.ckbNetwork ?? "testnet");
        if (deployment?.assets?.[0]) {
          baseType = getAssetType(deployment, deployment.assets[0].id);
        }
      } catch {
        // Fallback to standard xUDT payout occupied capacity below.
      }
    }

    const payoutOccupied =
      buy.ownerLock?.codeHash && baseType
        ? ccc.CellOutput.from(
            { lock: buy.ownerLock as ccc.ScriptLike, type: baseType },
            ("0x" + "00".repeat(16)) as Hex,
          ).capacity
        : 142_0000_0000n;

    return capacity >= orderOccupied + costBudget + offer + feeReserve + payoutOccupied;
  }

  private canSellOrderPartialFill(sell: OrderDoc, fillQuote: bigint, fee: bigint = 0n): boolean {
    if (sell.capacity === undefined || sell.capacity === null) {
      return true;
    }
    const capacity = BigInt(sell.capacity);
    const costBudget = BigInt(sell.costBudget ?? 100n * 100_000_000n);

    const orderOccupied =
      sell.lockScript?.codeHash && sell.lockScript?.args && sell.typeScript?.codeHash
        ? ccc.CellOutput.from(
            { lock: sell.lockScript as ccc.ScriptLike, type: sell.typeScript as ccc.ScriptLike },
            ("0x" + "00".repeat(16)) as Hex,
          ).capacity
        : 369_0000_0000n;

    const payoutOccupied = sell.ownerLock?.codeHash
      ? ccc.CellOutput.from({ lock: sell.ownerLock as ccc.ScriptLike }, "0x").capacity
      : 61_0000_0000n;

    const spare = capacity - orderOccupied - costBudget;
    return spare + (fillQuote - fee) >= payoutOccupied;
  }

  /**
   * Reconciles every in-flight RESERVED/PENDING order: confirms it, reverts it to LIVE, or
   * leaves it be. Confirmation is checked every call regardless of `reservedUntil` - that
   * field only bounds how long a stuck reservation is kept before giving up on it.
   */
  async retryFailSwaps(): Promise<void> {
    const inFlight = await Order.find({ status: { $in: ["RESERVED", "PENDING"] } });
    const expired = (order: OrderDoc) => Boolean(order.reservedUntil && order.reservedUntil <= new Date());

    for (const order of inFlight) {
      if (!order.pendingTxHash) {
        if (expired(order)) await this.revertToLive(order._id!);
        continue;
      }

      const pendingTx = await this.client.getTransaction(order.pendingTxHash as Hex);

      if (pendingTx?.status === "committed") {
        const recorded = await this.recordSettlement(order.pendingTxHash as Hex, pendingTx);
        // A leg that lost its counterpart (released, or reconciled separately) can never finish.
        if (!recorded && expired(order)) await this.revertToLive(order._id!);
        continue;
      }

      if (!pendingTx || pendingTx.status === "rejected") {
        // Our settlement is gone (dropped, rejected, or replaced). If another matcher's
        // transaction consumed the cell, reconcile that now instead of waiting out the TTL.
        if (!(await this.checkOrderLiveness(order))) continue;
        // "rejected" is final; "unknown" might just be node lag, so it waits for the TTL.
        if (pendingTx?.status === "rejected" || expired(order)) await this.revertToLive(order._id!);
        continue;
      }

      // Still pending in the mempool - only push the deadline out once it's actually due,
      // rather than resetting a full fresh TTL on every poll regardless of how close it is.
      if (expired(order)) {
        await Order.updateOne(
          { _id: order._id! },
          { $set: { reservedUntil: new Date(Date.now() + RESERVATION_TTL_MS) } },
        );
      }
    }
  }

  /**
   * Records a committed settlement as one trade per buy/sell leg. Safe to repeat: legs already
   * recorded are ignored, so an interrupted batch is completed on a later tick.
   * Returns false when the orders needed to describe it are not all known.
   */
  private async recordSettlement(
    txHash: Hex,
    settlement: NonNullable<Awaited<ReturnType<ccc.Client["getTransaction"]>>>,
  ): Promise<boolean> {
    if (!settlement.transaction || settlement.blockNumber === undefined || !settlement.blockHash) return false;

    // Makers are filled in input order, so the inputs define how the amounts were split.
    const inputs = settlement.transaction.inputs ?? [];
    const spentIds = inputs.map(
      (input) => `${input.previousOutput.txHash}:${input.previousOutput.index}`,
    );
    const found = new Map((await Order.find({ _id: { $in: spentIds } })).map((order) => [order._id!, order]));
    // Splitting the amounts correctly needs every order spent. An order created and filled within
    // `confirmationDepth` blocks was already spent before `findCells` scanned its block, so index
    // it from its historical cell now; non-DEX inputs (e.g. external fee inputs) are ignored.
    for (const [i, input] of inputs.entries()) {
      if (found.has(spentIds[i])) continue;
      const cell = await this.client.getCell(input.previousOutput);
      if (!cell) return false;
      if (this.isDexOrderLock(cell.cellOutput.lock)) {
        if (!cell.outPoint) return false;
        let indexed: OrderDoc | undefined;
        try {
          indexed = await this.indexOrderCell(cell);
        } catch {
          return false;
        }
        if (!indexed) return false;
        found.set(spentIds[i], indexed);
      }
    }
    const orders = spentIds.flatMap((id) => found.get(id) ?? []);
    const buys = orders.filter((order) => order.direction === "BID");
    const sells = orders.filter((order) => order.direction === "ASK");
    // One side must be a single order (the taker) matched against every order on the other.
    if (Math.min(buys.length, sells.length) !== 1) return false;

    const single = buys.length === 1 ? buys[0] : sells[0];
    const others = buys.length === 1 ? sells : buys;
    let unfilled = this.remainingBaseOf(single);

    for (const other of others) {
      const otherRemaining = this.remainingBaseOf(other);
      const tradedAmount = unfilled < otherRemaining ? unfilled : otherRemaining;
      unfilled -= tradedAmount;
      const buyOrder = single.direction === "BID" ? single : other;
      const sellOrder = single.direction === "BID" ? other : single;
      const price = executionPrice(settlement.transaction.witnesses?.[0] as Hex | undefined, spentIds, buyOrder, sellOrder);
      if (price === undefined) return false;

      // Not yet buried deep enough counts as handled: it is simply retried on a later tick.
      await this.emit({
        schemaVersion: 1,
        eventId: `trade-confirmed:${txHash}:${settlement.blockHash}:${buyOrder._id}:${sellOrder._id}`,
        occurredAt: new Date().toISOString(),
        transactionHash: txHash,
        blockNumber: settlement.blockNumber.toString(),
        blockHash: settlement.blockHash,
        eventType: "trade-confirmed",
        buyOrderOutPoint: { txHash: buyOrder.outPoint!.txHash as Hex, index: buyOrder.outPoint!.index.toString() },
        sellOrderOutPoint: { txHash: sellOrder.outPoint!.txHash as Hex, index: sellOrder.outPoint!.index.toString() },
        trade: {
          settlementTxHash: txHash,
          buyerLockHash: buyOrder.ownerLockHash as Hex,
          sellerLockHash: sellOrder.ownerLockHash as Hex,
          xudtTypeHash: sellOrder.xudtTypeHash as Hex,
          tokenAmount: tradedAmount.toString(),
          price,
          paidCapacity: price,
          confirmedAtBlock: settlement.blockNumber.toString(),
        },
      } as BotEvent);
    }
    return true;
  }

  private isDexOrderLock(lock: { codeHash: string; hashType: string }): boolean {
    return [this.config.dexOrderLockScript, this.v1Script].some(
      (script) => script?.codeHash === lock.codeHash && script.hashType === lock.hashType);
  }

  /** Ingests an event; "not buried deep enough yet" is expected and simply retried next tick. */
  private async emit(event: BotEvent): Promise<boolean> {
    try {
      await this.ingestionService.ingest(event);
      return true;
    } catch (err) {
      if (err instanceof AppError && err.statusCode === 409) return false;
      throw err;
    }
  }

  private async matchPendingOrders(): Promise<void> {
    const live = new Set(this._pendingPairOrders.map((order) => order._id!));
    this.health.prune(live);

    for (const { buy, sell, moreSells = [], moreBuys = [] } of this.findMatches(this._pendingPairOrders).slice(0, MAX_MATCHES_PER_TICK)) {
      try {
        if (moreBuys.length > 0) {
          const txHash = await this.executeTrade(buy, sell, ...moreBuys);
          for (const leg of [buy, ...moreBuys]) this.health.recordSuccess(leg._id!, sell._id!);
          console.info(`DexOrderBot matched sell ${sell._id} with buy ${buy._id} and up to ${moreBuys.length} more buy(s): ${txHash}`);
        } else {
          const txHash = await this.executeTrade(buy, sell, ...moreSells);
          for (const leg of [sell, ...moreSells]) this.health.recordSuccess(buy._id!, leg._id!);
          const offered = moreSells.length > 0 ? ` and up to ${moreSells.length} more sell(s)` : "";
          console.info(`DexOrderBot matched buy ${buy._id} with sell ${sell._id}${offered}: ${txHash}`);
        }
      } catch (err) {
        if (moreBuys.length > 0) {
          await this.handleBatchFailure(sell, [buy, ...moreBuys], err);
        } else if (moreSells.length > 0) {
          await this.handleBatchFailure(buy, [sell, ...moreSells], err);
        } else {
          await this.handleMatchFailure(buy, sell, err);
        }
      }
    }
  }

  /**
   * Permissionlessly refunds expired V2 orders (`refundAfter` elapsed) back to their makers so
   * stale cells never linger on-chain or in the orderbook.
   */
  async refundExpiredOrders(): Promise<number> {
    const candidates = await Order.find({
      status: "LIVE",
      orderVersion: 2,
      refundAfter: { $exists: true, $nin: [null, "", "0"] },
    });
    if (candidates.length === 0) return 0;

    const tipHeader = await this.client.getTipHeader();
    const chainTimeSec = BigInt(tipHeader.timestamp) / 1000n;
    let refunded = 0;

    for (const order of candidates) {
      const deadline = BigInt(order.refundAfter ?? 0);
      // CKB enforces median block time against `since`; allow a 10-minute buffer past deadline.
      if (deadline <= 0n || chainTimeSec < deadline + 600n) continue;
      if (this.health.isOrderQuarantined(order._id!)) continue;

      try {
        if (!(await this.checkOrderLiveness(order))) continue;

        const tx = buildV2TimedRefund({
          order: {
            order: this.toDexV2Order(order),
            outPoint: {
              txHash: order.outPoint!.txHash,
              index: Number(order.outPoint!.index),
            },
            cellCapacity: BigInt(order.capacity),
            ownerLock: order.ownerLock as ccc.ScriptLike,
            orderLock: order.lockScript as ccc.ScriptLike,
            typeScript: order.typeScript as ccc.ScriptLike | undefined,
            cellData: (order.cellData ?? "0x") as Hex,
          },
          dexOrderLockCellDep: this.dexCellDeps[0],
          xudtCellDeps: this.xudtCellDeps,
        });

        const txHash = await this.submit(tx);
        console.info(`DexOrderBot refunded expired order ${order._id}: ${txHash}`);
        this.health.quarantineOrder(order._id!, 5 * 60_000);
        refunded++;
      } catch (err) {
        console.warn(`DexOrderBot timed refund failed for ${order._id}:`, err);
        this.health.quarantineOrder(order._id!);
      }
    }

    return refunded;
  }

  /**
   * A failed batch cannot be blamed on one leg, so no maker is penalized. A taker that can be partially
   * filled retries one maker at a time; one that cannot keeps batching, after a growing delay.
   */
  private async handleBatchFailure(taker: OrderDoc, makers: OrderDoc[], err: unknown): Promise<void> {
    let canPartial: boolean;
    if (taker.direction === "BID") {
      canPartial = this.canBuyOrderPartialFill(taker);
    } else {
      const first = makers[0];
      const firstFill = this.remainingBaseOf(taker) < this.remainingBaseOf(first)
        ? this.remainingBaseOf(taker)
        : this.remainingBaseOf(first);
      const firstQuote = (firstFill * BigInt(first.priceNum ?? first.pricePerToken.toString())) / (BigInt(first.priceDen ?? 1) || 1n);
      const firstFee = (firstQuote * 20n) / BPS;
      canPartial = this.canSellOrderPartialFill(taker, firstQuote, firstFee);
    }

    let fallback: string;
    if (canPartial) {
      this.health.disableBatching(taker._id!);
      fallback = "falling back to single matches";
    } else {
      fallback = `retrying the batch in ${this.health.recordBatchFailure(taker._id!)}ms or later`;
    }
    const code = err instanceof AppError ? err.code : undefined;
    if (code === "ORDER_SPENT" || code === "COMPETING_SETTLEMENT") {
      await Promise.allSettled([taker, ...makers].map((order) => this.checkOrderLiveness(order)));
    }
    console.error(`DexOrderBot batch settlement for ${taker.direction === "BID" ? "buy" : "sell"} ${taker._id} failed; ${fallback}:`, err);
  }

  /** One failed pair must only penalize itself (or its provably unsettleable order), never the book. */
  private async handleMatchFailure(buy: OrderDoc, sell: OrderDoc, err: unknown): Promise<void> {
    const code = err instanceof AppError ? err.code : undefined;

    if (code === "INSUFFICIENT_BUY_CAPACITY") {
      // The buy cell can never fund a settlement; every sell it would meet fails the same way.
      this.health.quarantineOrder(buy._id!, ORDER_QUARANTINE_MS);
    } else if (code === "INSUFFICIENT_PARTIAL_FILL_CAPACITY") {
      // The order cannot fund a partial fill; back off this specific pair so it doesn't spin,
      // but keep both orders live for full-fill matches.
      const delay = this.health.recordPairFailure(buy._id!, sell._id!);
      console.warn(`DexOrderBot pair ${buy._id}/${sell._id} cannot partial fill (needs full fill); backed off ${delay}ms`);
    } else if (err instanceof AppError && /cost budget .* is insufficient/i.test(err.message)) {
      // Quarantine only the order that actually lacked budget so the valid counterparty remains matchable
      const buyV2 = this.toDexV2Order(buy);
      const sellV2 = this.toDexV2Order(sell);
      if (buyV2.costBudget < MIN_V2_SETTLEMENT_COST_BUDGET) {
        this.health.quarantineOrder(buy._id!);
      }
      if (sellV2.costBudget < MIN_V2_SETTLEMENT_COST_BUDGET) {
        this.health.quarantineOrder(sell._id!);
      }
    } else if (err instanceof AppError && err.statusCode === 400) {
      this.health.quarantineOrder(buy._id!);
      this.health.quarantineOrder(sell._id!);
    } else {
      const delay = this.health.recordPairFailure(buy._id!, sell._id!);
      if (code === "ORDER_SPENT" || code === "COMPETING_SETTLEMENT") {
        // Someone else is settling one of these: re-check the cells so the DB catches up now.
        await Promise.allSettled([this.checkOrderLiveness(buy), this.checkOrderLiveness(sell)]);
      }
      console.warn(`DexOrderBot pair ${buy._id}/${sell._id} backed off ${delay}ms`);
    }
    console.error("DexOrderBot match execution failed:", err);
  }

  private matchGroupKey(order: OrderDoc): string {
    return `${order.xudtTypeHash}:${order.remainingAmount}:${order.pricePerToken.toString()}`;
  }

  private async reserve(orderId: string): Promise<OrderDoc | null> {
    return Order.findOneAndUpdate(
      { _id: orderId, status: "LIVE" },
      { $set: { status: "RESERVED", reservedUntil: new Date(Date.now() + RESERVATION_TTL_MS) } },
      { new: true },
    );
  }

  private async resolveScanCursor(): Promise<bigint> {
    const [checkpoint] = await ChainCheckpoint.find().sort({ blockNumber: -1 }).limit(1).lean();
    if (checkpoint) return BigInt(checkpoint.blockNumber) + 1n;

    // Fresh checkpoint store (first run after upgrade): resume from the newest indexed order.
    const [latest] = await Order.find().sort({ blockNumber: -1 }).limit(1);
    return latest ? BigInt(latest.blockNumber) + 1n : 0n;
  }

  private async indexOrderCell(cell: ccc.Cell): Promise<OrderDoc | undefined> {
    const id = `${cell.outPoint.txHash}:${cell.outPoint.index}`;
    const known = await Order.findById(id, { status: 1 }).lean();
    if (known && known.status !== "ORPHANED") return undefined;

    let decoded: DecodedDexOrderArgs;
    try {
      decoded = this.deserializeLockScriptAndArgs(cell.cellOutput.lock);
    } catch (err) {
      console.warn(`skipping dex order cell ${id}: ${(err as Error).message}`);
      return undefined;
    }

    if (decoded.orderVersion === 2) {
      const deployment = getDeployment(this.config?.ckbNetwork ?? "testnet");
      if (
        deployment?.market?.marketHash &&
        decoded.marketConfigHash?.toLowerCase() !== deployment.market.marketHash.toLowerCase()
      ) {
        console.warn(`skipping dex order cell ${id}: retired marketConfigHash ${decoded.marketConfigHash}`);
        return undefined;
      }
      if (decoded.direction === "ASK") {
        if (!cell.cellOutput.type) {
          console.warn(`skipping dex order cell ${id}: SELL order cell must carry a type script`);
          return undefined;
        }
        const heldAmount = this.decodeUdtAmount(cell.outputData);
        if (heldAmount === undefined || heldAmount !== decoded.tokenAmount) {
          console.warn(`skipping dex order cell ${id}: cell token amount does not match declared args`);
          return undefined;
        }
      }
    } else {
      if (!this.supportedAssetHashes.has(decoded.udtTypeHash)) {
        console.warn(`skipping dex order cell ${id}: unsupported manifest asset`);
        return undefined;
      }

      if (decoded.direction === "ASK") {
        // A SELL order cell must hold exactly the declared xUDT and amount up front.
        if (!cell.cellOutput.type || cell.cellOutput.type.hash() !== decoded.udtTypeHash) {
          console.warn(`skipping dex order cell ${id}: missing or mismatched xUDT type script`);
          return undefined;
        }
        const heldAmount = this.decodeUdtAmount(cell.outputData);
        if (heldAmount === undefined || heldAmount !== decoded.tokenAmount) {
          console.warn(`skipping dex order cell ${id}: cell token amount does not match declared args`);
          return undefined;
        }
      } else {
        // A BUY order cell must hold plain CKB only - no type script, no token data.
        if (cell.cellOutput.type) {
          console.warn(`skipping dex order cell ${id}: BUY order cell must not carry a type script`);
          return undefined;
        }
        if (cell.cellOutput.capacity <= decoded.pricePerToken) {
          console.warn(`skipping dex order cell ${id}: BUY order capacity does not exceed its own price`);
          return undefined;
        }
      }
    }

    const creatingTx = await this.client.getTransaction(cell.outPoint.txHash);
    if (!creatingTx || creatingTx.status !== "committed" || creatingTx.blockNumber === undefined) {
      return undefined;
    }

    // Trust the owner lock only if it appears among the creating tx's own inputs,
    // or if this cell is a successor order whose lineage is known in the DB.
    let ownerLock = await this.findInputWithLockHash(
      creatingTx.transaction,
      decoded.makerLockHash,
    );
    if (!ownerLock) {
      const prevOrder = await Order.findOne({
        ownerLockHash: decoded.makerLockHash,
        ownerLock: { $exists: true, $ne: null },
      }).lean();
      if (prevOrder?.ownerLock) {
        ownerLock = ccc.Script.from(prevOrder.ownerLock as ccc.ScriptLike);
      }
    }
    if (!ownerLock) {
      console.warn(
        `skipping dex order cell ${id}: no creating-tx input matches maker lock hash ${decoded.makerLockHash}`,
      );
      return undefined;
    }

    const ownerAddress = ccc.Address.fromScript(ownerLock, this.client).toString();

    try {
      await this.emit({
        schemaVersion: 1,
        eventId: `order-confirmed:${id}:${creatingTx.blockHash}`,
        occurredAt: new Date().toISOString(),
        transactionHash: cell.outPoint.txHash,
        blockNumber: creatingTx.blockNumber.toString(),
        blockHash: creatingTx.blockHash,
        eventType: "order-confirmed",
        outPoint: { txHash: cell.outPoint.txHash, index: cell.outPoint.index.toString() },
        order: {
          lockScript: cell.cellOutput.lock,
          typeScript: cell.cellOutput.type,
          cellData: cell.outputData,
          capacity: cell.cellOutput.capacity.toString(),
          ownerLock,
          ownerLockHash: decoded.makerLockHash,
          ownerAddress,
          direction: decoded.direction,
          pricePerToken: decoded.pricePerToken.toString(),
          tokenAmount: decoded.tokenAmount.toString(),
          xudtTypeHash: decoded.udtTypeHash,
          blockNumber: creatingTx.blockNumber.toString(),
          txIndex: (creatingTx.txIndex ?? 0n).toString(),
        },
      } as BotEvent);
    } catch (err) {
      if (err instanceof AppError && err.statusCode === 422) {
        console.warn(`skipping unverified dex order cell ${id}: ${(err as Error).message}`);
        return undefined;
      }
      throw err;
    }

    return (await Order.findById(id)) ?? undefined;
  }

  /** Re-checks tracked LIVE/RESERVED orders for cancellations or fills made outside executeTrade. */
  private async sweepTrackedOrders(): Promise<void> {
    const tracked = await Order.find({ status: { $in: ["LIVE", "RESERVED"] } });
    for (let start = 0; start < tracked.length; start += LIVENESS_BATCH_SIZE) {
      const batch = tracked.slice(start, start + LIVENESS_BATCH_SIZE);
      const cells = await Promise.all(batch.map((order) => this.client.getCellLive(order.outPoint!, false)));
      // Only the lookups run in parallel. Spent orders are reconciled one at a time, because
      // two of them can belong to the same settlement.
      for (const [i, order] of batch.entries()) {
        if (!cells[i]) await this.reconcileSpentOrder(order);
      }
    }
  }

  private async reconcileSpentOrder(order: OrderDoc): Promise<void> {
    if (order.status === "FILLED" || order.status === "CANCELED") return;

    // Orders with identical terms share one lock script, so a lock-indexed input record may
    // belong to a sibling order: only a committed tx that spends *this* outpoint counts.
    let spendingTxHash: Hex | undefined;
    let spendingTx: Awaited<ReturnType<ccc.Client["getTransaction"]>>;
    for await (const record of this.client.findTransactionsByLock(
      order.lockScript,
      null,
      false,
      "asc",
    )) {
      if (!record.isInput) continue;
      const candidate = await this.client.getTransaction(record.txHash);
      if (candidate?.status !== "committed") continue;
      const spendsOrder = candidate.transaction.inputs.some(
        (input) =>
          input.previousOutput.txHash === order.outPoint!.txHash &&
          input.previousOutput.index.toString() === order.outPoint!.index.toString(),
      );
      if (spendsOrder) {
        spendingTxHash = record.txHash;
        spendingTx = candidate;
        break;
      }
    }

    // The indexer hasn't caught up with the spend yet; try again on the next sweep.
    if (!spendingTxHash || !spendingTx) return;

    // Mirrors the contract's own rule: the spend is a maker cancellation iff one of its
    // inputs carries the maker's lock hash; otherwise it's a match settlement.
    const cancellationInput = await this.findInputWithLockHash(
      spendingTx.transaction,
      order.ownerLockHash as Hex,
    );

    if (!cancellationInput) {
      const isTimedRefund =
        order.orderVersion === 2 &&
        order.refundAfter &&
        BigInt(order.refundAfter) > 0n &&
        spendingTx.transaction.inputs.some(
          (input) =>
            input.previousOutput.txHash === order.outPoint!.txHash &&
            input.previousOutput.index.toString() === order.outPoint!.index.toString() &&
            input.since !== undefined &&
            BigInt(input.since) !== 0n,
        );

      if (!isTimedRefund) {
        // Settled by another matcher (or a replaced transaction of ours): record it as a trade
        // through ingestion so it is chain-verified and buried before the orders turn FILLED.
        const recorded = await this.recordSettlement(spendingTx.transaction.hash() as Hex, spendingTx);
        if (!recorded && spendingTx.blockNumber !== undefined) {
          const tip = await this.client.getTip();
          const confirmations = tip >= spendingTx.blockNumber ? tip - spendingTx.blockNumber + 1n : 0n;
          if (confirmations >= BigInt(this.config.confirmationDepth)) {
            console.warn(
              `Order ${order._id} spent in confirmed tx ${spendingTxHash} could not reconstruct all legs; resolving FILLED`,
            );
            await this.markAsResolved(order._id!, "FILLED", spendingTxHash);
            const realtime = RealtimeBroadcaster.getInstance();
            await Promise.allSettled([
              order.xudtTypeHash ? realtime.emitOrderbook(order.xudtTypeHash) : Promise.resolve(),
              order.ownerLockHash ? realtime.emitMakerOrders(order.ownerLockHash) : Promise.resolve(),
            ]);
          }
        }
        return;
      }
    }

    // Route through the same ingestion pipeline order-confirmed/trade-confirmed already
    // use, rather than writing the status directly - that's what actually pushes the WS
    // update (emitMakerOrders/emitOrderbook), not just the DB write.
    if (spendingTx.blockNumber === undefined || !spendingTx.blockHash) return;
    await this.emit({
      schemaVersion: 1,
      eventId: `order-cancelled:${spendingTxHash}:${spendingTx.blockHash}:${order._id}`,
      occurredAt: new Date().toISOString(),
      transactionHash: spendingTxHash,
      blockNumber: spendingTx.blockNumber.toString(),
      blockHash: spendingTx.blockHash,
      eventType: "order-cancelled",
      outPoint: { txHash: order.outPoint!.txHash as Hex, index: order.outPoint!.index.toString() },
      cancelledByTxHash: spendingTxHash,
    } as BotEvent);
  }

  private async revertToLive(orderId: string): Promise<void> {
    await Order.updateOne(
      { _id: orderId },
      { $set: { status: "LIVE", reservedUntil: null, pendingTxHash: null } },
    );
  }

  private async refreshPendingPairOrders(): Promise<void> {
    const deployment = getDeployment(this.config?.ckbNetwork ?? "testnet");
    const filter: Record<string, unknown> = {
      status: "LIVE",
      "lockScript.codeHash": this.config.dexOrderLockScript.codeHash,
    };
    if (deployment?.market?.marketHash) {
      filter.marketConfigHash = deployment.market.marketHash;
    }
    const live = await Order.find(filter);
    this._pendingPairOrders = this.sort(live);
  }

  /** Finds the first input of `tx` whose previous cell's lock hashes to `lockHash`, resolving it on-chain. */
  private async findInputWithLockHash(
    tx: ccc.Transaction,
    lockHash: Hex,
  ): Promise<ccc.Script | undefined> {
    for (const input of tx.inputs) {
      const prevCell = await this.client.getCell(input.previousOutput);
      if (prevCell && prevCell.cellOutput.lock.hash() === lockHash) {
        return prevCell.cellOutput.lock;
      }
    }
    return undefined;
  }

  private decodeUdtAmount(outputData: Hex): bigint | undefined {
    const buf = toBuffer(outputData);
    if (buf.length < 16) return undefined;
    return ccc.numLeFromBytes(toHex(buf.subarray(0, 16)));
  }
}
