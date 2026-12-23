// Keeps standing buy and sell quotes around the last trade price from a funded wallet, so a user's order finds a counterparty at once.
import { ccc } from "@ckb-ccc/core";
import Order, { type OrderStatus } from "../models/order.js";
import Trade from "../models/trade.js";
import type { Config, Hex, LiquidityConfig } from "../types/index.js";
import { getDeployment, getAssetType, createDeploymentClient } from "../../../shared/deployment.mjs";
import {
  BPS,
  ceilDiv,
  encodeDexV2Order,
  encodeDexV2RefundWitness,
  validateDexV2Order,
  type DexV2MarketConfig,
  type DexV2Order,
} from "../utils/dex-v2-codec.js";

type Direction = "ASK" | "BID";

const FEE_RATE = 1_000n;
/** Same budget the UI gives each order; it pays the order's share of settlement costs. */
const COST_BUDGET = 100n * 100_000_000n;
const MAX_NETWORK_FEE = 10_000n;
const MAX_REFUND_FEE = 10_000n;
/** A sent order that never shows up in the database is assumed dropped after this long. */
const IN_FLIGHT_TIMEOUT_MS = 5 * 60_000;
const ACTIVE_STATUSES: OrderStatus[] = ["DISCOVERED", "LIVE", "RESERVED", "PENDING", "SETTLEMENT_SUBMITTED"];

/** The prices to quote around a reference price: sells above it, buys below it. */
export function quotePrices(reference: number, spreadBps: number): { ask: number; bid: number } {
  const spread = spreadBps / Number(BPS);
  return { ask: reference * (1 + spread), bid: reference * (1 - spread) };
}

/**
 * The market price behind the last trade. A trade against the bot happened at the bot's own
 * quote, so its spread is taken back out; otherwise the bot's fills would push the price it
 * quotes from further away with every swap.
 */
export function referenceFromTrade(
  tradePrice: number,
  botSide: "SELL" | "BUY" | undefined,
  spreadBps: number,
): number {
  const spread = spreadBps / Number(BPS);
  if (botSide === "SELL") return tradePrice / (1 + spread);
  if (botSide === "BUY") return tradePrice / (1 - spread);
  return tradePrice;
}

/**
 * Moves the quote centre toward the side the wallet is short of. `tokenShare` is the share of the
 * wallet's value held in tokens: all CKB (0) raises both quotes by `skewBps` so users' sells
 * fill the bid; all tokens (1) lowers them so users' buys fill the ask. Balanced (0.5) changes nothing.
 */
export function skewedCenter(reference: number, tokenShare: number, skewBps: number): number {
  if (skewBps <= 0) return reference;
  const share = Math.min(1, Math.max(0, tokenShare));
  return reference * (1 + ((0.5 - share) * 2 * skewBps) / Number(BPS));
}

/** True once a partly filled quote has fallen below `belowPct` percent of its original size. */
export function isDepleted(remaining: bigint, initial: bigint, belowPct: number): boolean {
  if (belowPct <= 0 || initial <= 0n || remaining >= initial) return false;
  return remaining * 100n < initial * BigInt(belowPct);
}

export function needsRequote(current: number, target: number, requoteBps: number): boolean {
  return Math.abs(current - target) / target > requoteBps / Number(BPS);
}

interface InFlight {
  direction: Direction;
  at: number;
}

interface QuoteDoc {
  _id: string;
  direction: Direction;
  status: string;
  pricePerToken: string;
  capacity: string;
  initialBase?: string;
  remainingBase?: string;
  remainingOffer?: string;
  typeScript?: ccc.ScriptLike | null;
  cellData?: string;
  outPoint: { txHash: string; index: string };
}

export default class LiquidityMaker {
  private readonly client: ccc.Client;
  private readonly signer: ccc.SignerCkbPrivateKey;
  private readonly market: DexV2MarketConfig;
  private readonly marketHash: Hex;
  private readonly tokenType: ccc.Script;
  private readonly dexLock: { codeHash: Hex; hashType: ccc.HashType; args: Hex };
  private readonly dexCellDeps: ccc.CellDepLike[];
  private readonly xudtCellDeps: ccc.CellDepLike[];

  private lock!: ccc.Script;
  private _lockHash!: Hex;
  private timer: ReturnType<typeof setInterval> | undefined;
  private running = false;
  private readonly sent = new Map<string, InFlight>();
  private readonly cancelling = new Map<string, number>();
  private readonly lastNotice = new Map<string, string>();
  private readonly lastRefill = new Map<Direction, number>();

  constructor(
    private readonly config: Config,
    private readonly liquidity: LiquidityConfig,
  ) {
    const deployment = getDeployment(config.ckbNetwork);
    if (!deployment.market) throw new Error("The deployment has no market for the liquidity wallet to quote");
    this.client = createDeploymentClient(ccc, deployment, config.ckbRpcUrl);
    this.signer = new ccc.SignerCkbPrivateKey(this.client, liquidity.privateKey);

    const m = deployment.market.config;
    this.market = {
      admin: m.admin, treasury: m.treasury, base: m.base, quote: m.quote,
      makerBps: m.makerBps, takerBps: m.takerBps,
      lotSize: BigInt(m.lotSize), minOrder: BigInt(m.minOrder), maxOrder: BigInt(m.maxOrder),
      tickNum: BigInt(m.tickNum), tickDen: BigInt(m.tickDen), status: m.status,
    };
    this.marketHash = deployment.market.marketHash;
    const asset = deployment.assets.find((a: { id: string }) =>
      ccc.Script.from(getAssetType(deployment, a.id)).hash().toLowerCase() === m.base.toLowerCase());
    if (!asset) throw new Error("The market's base token is not a supported asset in the deployment");
    this.tokenType = ccc.Script.from(getAssetType(deployment, asset.id));
    this.dexLock = {
      codeHash: config.dexOrderLockScript.codeHash,
      hashType: config.dexOrderLockScript.hashType,
      args: "0x",
    };
    this.dexCellDeps = deployment.dex.cellDeps.map(({ cellDep }: { cellDep: ccc.CellDepLike }) => cellDep);
    this.xudtCellDeps = deployment.knownScripts.XUdt.cellDeps.map(({ cellDep }: { cellDep: ccc.CellDepLike }) => cellDep);
  }

  /** The wallet's order owner hash. Only available after `init()`. */
  get lockHash(): Hex {
    return this._lockHash;
  }

  static fromConfig(config: Config): LiquidityMaker | undefined {
    return config.liquidity ? new LiquidityMaker(config, config.liquidity) : undefined;
  }

  async init(): Promise<{ address: string; lockHash: Hex }> {
    const { script } = await this.signer.getRecommendedAddressObj();
    this.lock = script;
    this._lockHash = script.hash() as Hex;
    return { address: ccc.Address.fromScript(script, this.client).toString(), lockHash: this._lockHash };
  }

  start(): void {
    if (this.timer) return;
    if (this.liquidity.dryRun) console.warn("LiquidityMaker is in dry-run mode: quotes are built and logged but never sent");
    void this.runCycle();
    this.timer = setInterval(() => void this.runCycle(), this.liquidity.intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async runCycle(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.requote();
    } catch (err) {
      console.error("LiquidityMaker cycle failed:", err);
    } finally {
      this.running = false;
    }
  }

  /** Last trade price (excluding the bot's own spread), or the configured starting price before any trade. */
  async referencePrice(): Promise<number | undefined> {
    const last = await Trade.findOne({ status: "CONFIRMED", xudtTypeHash: this.market.base })
      .sort({ blockNum: -1, _id: -1 })
      .lean();
    if (!last) return this.liquidity.initialPrice;

    const botSide = last.sellerLockHash === this._lockHash ? "SELL"
      : last.buyerLockHash === this._lockHash ? "BUY"
      : undefined;
    const price = Number(last.price);
    return Number.isFinite(price) && price > 0
      ? referenceFromTrade(price, botSide, this.liquidity.spreadBps)
      : this.liquidity.initialPrice;
  }

  private async requote(): Promise<void> {
    const reference = await this.referencePrice();
    if (reference === undefined) {
      this.notice("price", "no trade yet and LIQUIDITY_INITIAL_PRICE is not set; not quoting");
      return;
    }

    const own = (await Order.find({
      ownerLockHash: this._lockHash,
      status: { $in: ACTIVE_STATUSES },
    }).lean()) as unknown as QuoteDoc[];
    await this.pruneBookkeeping(own);

    const centre = skewedCenter(reference, await this.tokenShare(reference, own), this.liquidity.skewBps);
    const { ask, bid } = quotePrices(centre, this.liquidity.spreadBps);

    await this.maintain("ASK", ask, own);
    await this.maintain("BID", bid, own);
  }

  /** Share of the wallet's value (free and quoted) held in tokens. Only read when skewing is on. */
  private async tokenShare(reference: number, own: QuoteDoc[]): Promise<number> {
    if (this.liquidity.skewBps <= 0) return 0.5;
    try {
      let tokens = await this.tokenBalance();
      let ckb = 0n;
      const free = await this.signer.getBalance();
      if (free > this.liquidity.minCkbReserve) ckb += free - this.liquidity.minCkbReserve;
      for (const order of own) {
        if (order.direction === "ASK") tokens += BigInt(order.remainingBase ?? "0");
        else ckb += BigInt(order.remainingOffer ?? "0");
      }
      const tokenValue = Number(tokens) * reference;
      const total = tokenValue + Number(ckb);
      return total > 0 ? tokenValue / total : 0.5;
    } catch (err) {
      this.notice("skew", `could not read balances to skew quotes: ${(err as Error).message}`);
      return 0.5;
    }
  }

  /** Forgets sends the database has since picked up (or that never landed) and finished cancels. */
  private async pruneBookkeeping(own: QuoteDoc[]): Promise<void> {
    const now = Date.now();
    for (const [txHash, sent] of this.sent) {
      const indexed = await Order.exists({ _id: `${txHash}:0` });
      if (indexed || now - sent.at > IN_FLIGHT_TIMEOUT_MS) this.sent.delete(txHash);
    }
    const active = new Set(own.map((order) => order._id));
    for (const [id, at] of this.cancelling) {
      if (!active.has(id) || now - at > IN_FLIGHT_TIMEOUT_MS) this.cancelling.delete(id);
    }
  }

  /** Keeps exactly one quote per side: places one when there is none, replaces one that has drifted. */
  private async maintain(direction: Direction, target: number, own: QuoteDoc[]): Promise<void> {
    const mine = own.filter((order) => order.direction === direction);
    const inFlight = [...this.sent.values()].some((sent) => sent.direction === direction);

    if (mine.length > 0 || inFlight) {
      const now = Date.now();
      for (const order of mine) {
        if (order.status !== "LIVE" || this.cancelling.has(order._id)) continue;
        const drifted = needsRequote(Number(order.pricePerToken), target, this.liquidity.requoteBps);
        const depleted = !drifted
          && isDepleted(BigInt(order.remainingBase ?? "0"), BigInt(order.initialBase ?? "0"), this.liquidity.refillBelowPct)
          && now - (this.lastRefill.get(direction) ?? 0) >= this.liquidity.refillCooldownMs;
        if (!drifted && !depleted) continue;
        if (depleted) this.lastRefill.set(direction, now);
        await this.cancel(order, drifted ? "stale" : "partly filled");
      }
      return;
    }

    try {
      await this.place(direction, target);
    } catch (err) {
      this.notice(direction, `could not place the ${direction === "ASK" ? "sell" : "buy"} quote: ${(err as Error).message}`);
    }
  }

  /** Repeated problems are logged once, not on every cycle. */
  private notice(key: string, message: string): void {
    if (this.lastNotice.get(key) === message) return;
    this.lastNotice.set(key, message);
    console.warn(`LiquidityMaker: ${message}`);
  }

  private priceNumFor(price: number): bigint {
    const { tickNum, tickDen } = this.market;
    const raw = BigInt(Math.max(1, Math.round(price * Number(tickDen))));
    const stepped = (raw / tickNum) * tickNum;
    return stepped > 0n ? stepped : tickNum;
  }

  private async tokenBalance(): Promise<bigint> {
    let total = 0n;
    for await (const cell of this.signer.findCells({ script: this.tokenType }, true)) {
      total += ccc.udtBalanceFrom(cell.outputData);
    }
    return total;
  }

  private async place(direction: Direction, price: number): Promise<void> {
    const isSell = direction === "ASK";
    const priceNum = this.priceNumFor(price);
    const { lotSize, tickDen, minOrder } = this.market;

    let size = this.liquidity.orderSize - (this.liquidity.orderSize % lotSize);
    if (isSell) {
      const held = await this.tokenBalance();
      if (held < size) size = held - (held % lotSize);
    }
    if (size < minOrder || size <= 0n) {
      this.notice(direction, `not enough tokens to quote a sell (have ${size}, minimum order ${minOrder})`);
      return;
    }

    const offer = isSell ? size : ceilDiv(size * priceNum, tickDen);
    const worstRate = BigInt(Math.max(this.market.makerBps, this.market.takerBps));
    const order: DexV2Order = {
      side: isSell ? "SELL" : "BUY",
      kind: "LIMIT",
      owner: this._lockHash,
      market: this.marketHash,
      nonce: ccc.hexFrom(crypto.getRandomValues(new Uint8Array(32))) as Hex,
      priceNum,
      priceDen: tickDen,
      initialBase: size,
      remainingBase: size,
      remainingOffer: offer,
      feeReserve: isSell ? 0n : ceilDiv(offer * worstRate, BPS),
      costBudget: COST_BUDGET,
      maxNetworkFee: MAX_NETWORK_FEE,
      maxRefundFee: MAX_REFUND_FEE,
      refundAfter: 0n,
      minFill: lotSize <= size ? lotSize : 1n,
    };
    validateDexV2Order(order, this.market);

    const orderLock = ccc.Script.from({ ...this.dexLock, args: encodeDexV2Order(order) });
    const capacity = isSell ? this.sellCapacity(orderLock, size) : this.buyCapacity(orderLock, order);
    const free = await this.signer.getBalance();
    if (free < capacity + this.liquidity.minCkbReserve) {
      this.notice(direction, `not enough free CKB for a ${isSell ? "sell" : "buy"} quote: needs ${ccc.fixedPointToString(capacity + this.liquidity.minCkbReserve)}, has ${ccc.fixedPointToString(free)}`);
      return;
    }

    const tx = isSell ? await this.buildSell(orderLock, capacity, size) : await this.buildBuy(orderLock, capacity);
    if (this.liquidity.dryRun) {
      this.notice(`dry:${direction}`, `dry run: would place a ${isSell ? "sell" : "buy"} quote: ${size} @ ${priceNum}/${tickDen}`);
      return;
    }
    const txHash = await this.signer.sendTransaction(tx);
    this.sent.set(txHash, { direction, at: Date.now() });
    this.lastNotice.delete(direction);
    console.info(`LiquidityMaker placed a ${isSell ? "sell" : "buy"} quote: ${size} @ ${priceNum}/${tickDen} (${txHash})`);
  }

  /**
   * A sell cell must also be able to fund the CKB payout cell a partial fill creates, or the
   * matcher can only ever fill it completely.
   */
  private sellCapacity(orderLock: ccc.Script, size: bigint): bigint {
    const occupied = ccc.CellOutput.from({ lock: orderLock, type: this.tokenType }, ccc.numLeToBytes(size, 16)).capacity;
    const payout = ccc.CellOutput.from({ lock: this.lock }, "0x").capacity;
    return occupied + COST_BUDGET + payout;
  }

  /** Mirrors the matcher's partial-fill rule: order cell, budget, offer, fee reserve and a token payout cell. */
  private buyCapacity(orderLock: ccc.Script, order: DexV2Order): bigint {
    const occupied = ccc.CellOutput.from({ lock: orderLock }, "0x").capacity;
    const tokenPayout = ccc.CellOutput.from({ lock: this.lock, type: this.tokenType }, ccc.numLeToBytes(1n, 16)).capacity;
    return occupied + tokenPayout + COST_BUDGET + order.remainingOffer + order.feeReserve;
  }

  private async buildSell(orderLock: ccc.Script, capacity: bigint, size: bigint): Promise<ccc.Transaction> {
    const tx = ccc.Transaction.from({
      outputs: [{ lock: orderLock, type: this.tokenType, capacity }],
      outputsData: [ccc.numLeToBytes(size, 16)],
    });
    tx.addCellDeps(this.dexCellDeps);
    tx.addCellDeps(this.xudtCellDeps);
    await tx.completeInputsByUdt(this.signer, this.tokenType);

    const inBalance = await tx.getInputsUdtBalance(this.client, this.tokenType);
    const outBalance = tx.getOutputsUdtBalance(this.tokenType);
    if (inBalance < outBalance) throw new Error("not enough tokens");
    if (inBalance > outBalance) {
      tx.addOutput({ lock: this.lock, type: this.tokenType }, ccc.numLeToBytes(inBalance - outBalance, 16));
    }
    await tx.completeInputsByCapacity(this.signer);
    await tx.completeFeeBy(this.signer, FEE_RATE);
    return tx;
  }

  private async buildBuy(orderLock: ccc.Script, capacity: bigint): Promise<ccc.Transaction> {
    const tx = ccc.Transaction.from({
      outputs: [{ lock: orderLock, capacity }],
      outputsData: ["0x"],
    });
    tx.addCellDeps(this.dexCellDeps);
    await tx.completeInputsByCapacity(this.signer);
    await tx.completeFeeBy(this.signer, FEE_RATE);
    return tx;
  }

  /** Returns one of the wallet's own quotes to the wallet. A new one is placed once the cancel is indexed. */
  private async cancel(order: QuoteDoc, why = "stale"): Promise<void> {
    const isSell = order.direction === "ASK";
    const tx = ccc.Transaction.from({
      inputs: [{ previousOutput: order.outPoint }],
      outputs: [{
        capacity: BigInt(order.capacity),
        lock: this.lock,
        type: isSell && order.typeScript ? ccc.Script.from(order.typeScript) : undefined,
      }],
      outputsData: [isSell ? (order.cellData ?? "0x") : "0x"],
    });
    tx.addCellDeps(this.dexCellDeps);
    if (isSell) tx.addCellDeps(this.xudtCellDeps);
    tx.setWitnessArgs(0, {
      lock: encodeDexV2RefundWitness({ action: "CANCEL", refundOutputIndex: 0, networkFee: 0n }),
    });
    await tx.completeInputsAddOne(this.signer);
    await tx.completeInputsByCapacity(this.signer);
    await tx.completeFeeBy(this.signer, FEE_RATE);

    if (this.liquidity.dryRun) {
      this.notice(`dry:cancel:${order._id}`, `dry run: would replace a ${why} ${isSell ? "sell" : "buy"} quote ${order._id}`);
      return;
    }
    this.cancelling.set(order._id, Date.now());
    try {
      const txHash = await this.signer.sendTransaction(tx);
      console.info(`LiquidityMaker replacing a ${why} ${isSell ? "sell" : "buy"} quote at ${order.pricePerToken} (${txHash})`);
    } catch (err) {
      // Most often the quote was filled in the meantime; the next cycle sees the real state.
      this.cancelling.delete(order._id);
      this.notice(`cancel:${order._id}`, `could not cancel ${order._id}: ${(err as Error).message}`);
    }
  }
}
