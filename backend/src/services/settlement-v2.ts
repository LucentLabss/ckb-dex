// Settlement Transaction Builder for CKB DEX V2 smart contracts.
// Reference: smart-contract/contracts/dex-order-lock-v2/src/main.rs and crates/dex-v2-core/src/lib.rs

import { ccc } from "@ckb-ccc/core";
import {
  DexV2Order,
  DexV2MarketConfig,
  DexV2Fill,
  encodeDexV2Order,
  encodeDexV2RefundWitness,
  encodeDexV2SettlementWitness,
  ceilDiv,
  INDEX_NONE,
  NATIVE_ASSET_HASH,
  BPS,
  MAX_ORDERS,
} from "../utils/dex-v2-codec.js";
import { Hex, Script } from "../types/index.js";
import AppError from "./error.js";
import { toBuffer, toHex } from "../utils/shared.js";

export interface SettlementInputOrder {
  order: DexV2Order;
  outPoint: { txHash: string; index: number };
  cellCapacity: bigint;
  ownerLock: ccc.ScriptLike;
  orderLock?: ccc.ScriptLike;
  typeScript?: ccc.ScriptLike;
  cellData: Hex;
}

export interface BuildSettlementParams {
  orders: SettlementInputOrder[];
  takerIndex: number;
  market: DexV2MarketConfig;
  treasuryLock: ccc.ScriptLike;
  dexOrderLock?: ccc.ScriptLike;
  dexOrderLockCellDep: ccc.CellDepLike;
  marketConfigCellDep: ccc.CellDepLike;
  xudtCellDeps: ccc.CellDepLike[];
  networkFeeRate?: bigint;
}

export interface BuiltSettlement {
  tx: ccc.Transaction;
  fills: DexV2Fill[];
  treasuryOutputIndex: number;
  totalFees: bigint;
}

const MIN_CELL_CAPACITY = 61_0000_0000n; // 61 CKB standard minimum occupied capacity for empty cell
const DEFAULT_FEE_SHARE = 100_000n; // 0.001 CKB default network fee share per order

/**
 * Builds a canonical V2 settlement transaction between orders (e.g. 1 BUY and 1 SELL, or batch).
 */
export function buildV2Settlement(params: BuildSettlementParams): BuiltSettlement {
  const { orders, takerIndex, market } = params;
  const treasuryLock = ccc.Script.from(params.treasuryLock);
  if (treasuryLock.hash() !== market.treasury) {
    throw new AppError(400, "Treasury lock script does not match the market configuration");
  }
  const n = orders.length;

  if (n < 2) {
    throw new AppError(400, "settlement requires at least 2 orders");
  }
  if (takerIndex >= n) {
    throw new AppError(400, `invalid taker index: ${takerIndex}`);
  }

  if (n > MAX_ORDERS) {
    throw new AppError(400, `settlement supports at most ${MAX_ORDERS} orders`);
  }

  const taker = orders[takerIndex];
  if (orders.some((o, i) => i !== takerIndex && o.order.side === taker.order.side)) {
    throw new AppError(400, "taker and maker cannot be on the same side");
  }

  // Every other order is a maker. They are filled in input order (the caller sorts them best
  // price first), so each must be fully consumed before the next one is touched.
  const makerFeeRate = BigInt(market.makerBps);
  const takerFeeRate = BigInt(market.takerBps);
  const executions = orders.map(() => ({ base: 0n, quote: 0n, fee: 0n }));
  let takerBaseLeft = taker.order.remainingBase;
  let takerQuote = 0n;
  let makerFees = 0n;

  for (let i = 0; i < n; i++) {
    if (i === takerIndex) continue;
    const maker = orders[i].order;
    const base = takerBaseLeft < maker.remainingBase ? takerBaseLeft : maker.remainingBase;
    if (base <= 0n) {
      throw new AppError(400, "fill base quantity must be positive");
    }
    // Each maker sets its own execution price.
    // If maker is SELL: quote = ceil(base * maker.priceNum / maker.priceDen)
    // If maker is BUY:  quote = base * maker.priceNum / maker.priceDen
    const quote = maker.side === "SELL"
      ? ceilDiv(base * maker.priceNum, maker.priceDen)
      : (base * maker.priceNum) / maker.priceDen;
    // Maker fees round down per execution; the taker's fee is charged once on its total.
    const fee = (quote * makerFeeRate) / BPS;

    executions[i] = { base, quote, fee };
    takerBaseLeft -= base;
    takerQuote += quote;
    makerFees += fee;
  }

  const takerFee = (takerQuote * takerFeeRate) / BPS;
  executions[takerIndex] = { base: taker.order.remainingBase - takerBaseLeft, quote: takerQuote, fee: takerFee };
  const totalFees = makerFees + takerFee;

  const isQuoteNative = market.quote === NATIVE_ASSET_HASH;

  // Resolve token types for base and quote assets
  const resolveAssetType = (assetHash: string) => {
    if (assetHash === NATIVE_ASSET_HASH) return undefined;
    return orders
      .map((o) => o.typeScript)
      .find((t) => t && ccc.Script.from(t).hash().toLowerCase() === assetHash.toLowerCase());
  };
  const baseType = resolveAssetType(market.base)
    ?? (market.base !== NATIVE_ASSET_HASH ? orders.map((o) => o.typeScript).find(Boolean) : undefined);
  const quoteType = isQuoteNative ? undefined : resolveAssetType(market.quote);

  // Treasury storage calculation
  // For native CKB: top-up is max(0, occupied - fees)
  // For UDT: top-up is minimum cell capacity
  const treasuryType = isQuoteNative ? undefined : quoteType;
  if (!isQuoteNative && totalFees > 0n && !treasuryType) {
    throw new AppError(400, "Missing quote asset type script for treasury payment");
  }
  const treasuryData = isQuoteNative ? "0x" : ccc.hexFrom(ccc.numLeToBytes(totalFees, 16));
  const treasuryOccupied = ccc.CellOutput.from({ lock: treasuryLock, type: treasuryType }, treasuryData).capacity;
  const nativeFees = isQuoteNative ? totalFees : 0n;
  const treasuryStorageTopUp = totalFees > 0n
    ? (treasuryOccupied > nativeFees ? treasuryOccupied - nativeFees : 0n)
    : 0n;

  // Storage share split: equal shares, remainder to taker
  const baseStorageShare = treasuryStorageTopUp / BigInt(n);
  const remainderStorageShare = treasuryStorageTopUp % BigInt(n);

  const fills: DexV2Fill[] = [];
  const outputs: ccc.CellOutputLike[] = [];
  const outputsData: Hex[] = [];

  // Helper to add an output
  const addOutput = (lock: ccc.ScriptLike, capacity: bigint, type?: ccc.ScriptLike, data: Hex = "0x"): number => {
    const idx = outputs.length;
    outputs.push({
      lock,
      capacity,
      type,
    });
    outputsData.push(data);
    return idx;
  };

  // 1. Payouts and successors for orders
  for (let i = 0; i < n; i++) {
    const isTaker = i === takerIndex;
    const ord = orders[i].order;
    const inputOrder = orders[i];

    const { base: fillBase, quote: fillQuote, fee } = executions[i];
    const storageShare = baseStorageShare + (isTaker ? remainderStorageShare : 0n);
    const networkFee = ord.maxNetworkFee < DEFAULT_FEE_SHARE ? ord.maxNetworkFee : DEFAULT_FEE_SHARE;
    const cost = networkFee + storageShare;
    if (ord.costBudget < cost) {
      throw new AppError(400, `order cost budget ${ord.costBudget} is insufficient for required cost ${cost}`);
    }
    const remainingCost = ord.costBudget - cost;

    const remainingBase = ord.remainingBase - fillBase;
    const remainingOffer = ord.side === "BUY"
      ? ord.remainingOffer - fillQuote
      : remainingBase;
    const remainingFeeReserve = ord.side === "BUY"
      ? (ord.feeReserve > fee ? ord.feeReserve - fee : 0n)
      : 0n;

    const isPartialFill = remainingBase > 0n && ord.kind === "LIMIT";

    // Successor order lock must match the input cell's lock (the DEX order lock script)
    const orderLock = inputOrder.orderLock
      ? ccc.Script.from(inputOrder.orderLock)
      : params.dexOrderLock
        ? ccc.Script.from(params.dexOrderLock)
        : ccc.Script.from(inputOrder.ownerLock);

    let successorCapacity = 0n;
    let successorLock: ccc.Script | undefined;
    let successorType: ccc.ScriptLike | undefined;
    let successorData: Hex = "0x";

    if (isPartialFill) {
      const nextOrder: DexV2Order = {
        ...ord,
        remainingBase,
        remainingOffer,
        feeReserve: remainingFeeReserve,
        costBudget: remainingCost,
      };
      const nextArgs = encodeDexV2Order(nextOrder);
      successorLock = ccc.Script.from({
        codeHash: orderLock.codeHash,
        hashType: orderLock.hashType,
        args: nextArgs,
      });

      if (ord.side === "BUY") {
        const successorOccupied = ccc.CellOutput.from({ lock: successorLock }, "0x").capacity;
        successorCapacity = successorOccupied + nextOrder.costBudget + (isQuoteNative ? (remainingOffer + remainingFeeReserve) : 0n);
        successorType = !isQuoteNative ? quoteType : undefined;
        successorData = "0x";
      } else {
        const udtData = Buffer.alloc(16);
        udtData.writeBigUInt64LE(remainingOffer & 0xffff_ffff_ffff_ffffn, 0);
        udtData.writeBigUInt64LE((remainingOffer >> 64n) & 0xffff_ffff_ffff_ffffn, 8);
        successorData = toHex(udtData);

        const successorOccupied = ccc.CellOutput.from({ lock: successorLock, type: baseType }, successorData).capacity;
        successorCapacity = successorOccupied + nextOrder.costBudget;
        successorType = baseType;
      }
    }

    // Capacity accounting matching on-chain contract:
    // expected_capacity = original_capacity + native_received - native_spent
    // accounted = returned_capacity + cost
    // returned_capacity = payoutCapacity + (successorCapacity if partial fill)
    const nativeReceived = ord.side === "BUY"
      ? (market.base === NATIVE_ASSET_HASH ? fillBase : 0n)
      : (isQuoteNative ? fillQuote - fee : 0n);
    const nativeSpent = ord.side === "BUY"
      ? (isQuoteNative ? fillQuote + fee : 0n)
      : (market.base === NATIVE_ASSET_HASH ? fillBase : 0n);

    const expectedCapacity = inputOrder.cellCapacity + nativeReceived - nativeSpent;
    const totalReturnedNeeded = expectedCapacity - cost;

    const isBuy = ord.side === "BUY";
    const payoutType = isBuy ? baseType : (isQuoteNative ? undefined : quoteType);
    let payoutData: Hex = "0x";
    if (isBuy || !isQuoteNative) {
      const udtAmount = isBuy ? fillBase : (fillQuote - fee);
      const udtAmountLe = Buffer.alloc(16);
      udtAmountLe.writeBigUInt64LE(udtAmount & 0xffff_ffff_ffff_ffffn, 0);
      udtAmountLe.writeBigUInt64LE((udtAmount >> 64n) & 0xffff_ffff_ffff_ffffn, 8);
      payoutData = toHex(udtAmountLe);
    }

    const minPayoutCapacity = ccc.CellOutput.from(
      { lock: inputOrder.ownerLock, type: payoutType },
      payoutData,
    ).capacity;

    let payoutCapacity = 0n;
    if (isPartialFill) {
      if (totalReturnedNeeded < successorCapacity + minPayoutCapacity) {
        throw new AppError(
          400,
          `order ${i} (${ord.side}) has insufficient capacity for partial fill: required at least ${successorCapacity + minPayoutCapacity} shannons (successor: ${successorCapacity}, min payout: ${minPayoutCapacity}), available ${totalReturnedNeeded} shannons`,
          "INSUFFICIENT_PARTIAL_FILL_CAPACITY",
        );
      }
      payoutCapacity = totalReturnedNeeded - successorCapacity;
    } else {
      if (totalReturnedNeeded < minPayoutCapacity) {
        throw new AppError(
          400,
          `order ${i} (${ord.side}) has insufficient capacity for payout: required at least ${minPayoutCapacity} shannons, available ${totalReturnedNeeded} shannons`,
          "INSUFFICIENT_PAYOUT_CAPACITY",
        );
      }
      payoutCapacity = totalReturnedNeeded;
    }

    const payoutIdx = addOutput(
      inputOrder.ownerLock,
      payoutCapacity,
      payoutType,
      payoutData,
    );


    let successorIdx = INDEX_NONE;
    if (isPartialFill && successorLock) {
      successorIdx = addOutput(
        successorLock,
        successorCapacity,
        successorType,
        successorData,
      );
    }

    fills.push({
      base: fillBase,
      quote: fillQuote,
      payout: payoutIdx,
      refund: INDEX_NONE,
      successor: successorIdx,
      networkFee,
      treasuryCapacity: storageShare,
    });
  }

  // 2. Treasury output
  let treasuryOutputIndex = INDEX_NONE;
  if (totalFees > 0n) {
    if (isQuoteNative) {
      treasuryOutputIndex = addOutput(
        treasuryLock,
        treasuryStorageTopUp + totalFees,
        undefined,
        "0x",
      );
    } else {
      const feeData = Buffer.alloc(16);
      feeData.writeBigUInt64LE(totalFees & 0xffff_ffff_ffff_ffffn, 0);
      feeData.writeBigUInt64LE((totalFees >> 64n) & 0xffff_ffff_ffff_ffffn, 8);

      treasuryOutputIndex = addOutput(
        treasuryLock,
        treasuryOccupied,
        treasuryType,
        toHex(feeData),
      );
    }
  }

  // 3. Assemble inputs
  const inputs: ccc.CellInputLike[] = orders.map((o) => ({
    previousOutput: {
      txHash: o.outPoint.txHash,
      index: o.outPoint.index,
    },
    since: 0,
  }));

  // 4. Build witness payload in WitnessArgs.lock
  const settlementWitness = encodeDexV2SettlementWitness({
    takerIndex,
    treasuryOutputIndex,
    fills,
  });

  const tx = ccc.Transaction.from({
    inputs,
    outputs,
    outputsData,
  });

  // Cell deps: DEX order lock, Market Config, and xUDT
  tx.addCellDeps([params.dexOrderLockCellDep, params.marketConfigCellDep, ...params.xudtCellDeps]);

  // Set witness for input 0
  tx.witnesses = [
    ccc.hexFrom(
      ccc.WitnessArgs.from({
        lock: settlementWitness,
      }).toBytes(),
    ),
  ];

  return {
    tx,
    fills,
    treasuryOutputIndex,
    totalFees,
  };
}

export const ABSOLUTE_TIMESTAMP_SINCE_FLAG = 0x4000_0000_0000_0000n;

export interface BuildTimedRefundParams {
  order: SettlementInputOrder;
  dexOrderLockCellDep: ccc.CellDepLike;
  xudtCellDeps: ccc.CellDepLike[];
  networkFeeRate?: bigint;
}

/**
 * Builds a permissionless V2 timed refund transaction (action = 2) for an expired order,
 * returning the cell's CKB/tokens back to `order.ownerLock` once `refundAfter` has passed.
 */
export function buildV2TimedRefund(params: BuildTimedRefundParams): ccc.Transaction {
  const { order } = params;
  const refundAfter = order.order.refundAfter;
  if (refundAfter <= 0n || refundAfter >= (1n << 56n)) {
    throw new AppError(400, "order does not have a valid timed refund deadline");
  }

  const isSell = order.order.side === "SELL";
  const ownerLock = ccc.Script.from(order.ownerLock);
  const outputType = isSell && order.typeScript ? ccc.Script.from(order.typeScript) : undefined;
  const outputData: Hex = isSell ? order.cellData : "0x";

  const occupied = ccc.CellOutput.from(
    { lock: ownerLock, type: outputType },
    outputData,
  ).capacity;

  const cellDeps: ccc.CellDepLike[] = [
    params.dexOrderLockCellDep,
    ...(isSell ? params.xudtCellDeps : []),
  ];

  const buildWithFee = (refundFee: bigint) => {
    const tx = ccc.Transaction.from({
      inputs: [
        {
          previousOutput: {
            txHash: order.outPoint.txHash,
            index: order.outPoint.index,
          },
          since: ABSOLUTE_TIMESTAMP_SINCE_FLAG | refundAfter,
        },
      ],
      outputs: [
        {
          lock: ownerLock,
          type: outputType,
          capacity: order.cellCapacity - refundFee,
        },
      ],
      outputsData: [outputData],
    });
    tx.addCellDeps(cellDeps);
    tx.witnesses = [
      ccc.hexFrom(
        ccc.WitnessArgs.from({
          lock: encodeDexV2RefundWitness({
            action: "REFUND",
            refundOutputIndex: 0,
            networkFee: refundFee,
          }),
        }).toBytes(),
      ),
    ];
    return tx;
  };

  const probe = buildWithFee(0n);
  const feeRate = params.networkFeeRate ?? 1_000n;
  const txBytes = BigInt(probe.toBytes().length + 4);
  const minFee = (txBytes * feeRate + 999n) / 1000n;
  const refundFee = minFee > 1_000n ? minFee : 1_000n;

  if (refundFee > order.order.maxRefundFee || refundFee > order.order.costBudget) {
    throw new AppError(400, `timed refund fee ${refundFee} exceeds order refund budget`);
  }
  if (order.cellCapacity < refundFee || order.cellCapacity - refundFee < occupied) {
    throw new AppError(400, "order cell capacity is insufficient to cover timed refund fee");
  }

  return buildWithFee(refundFee);
}
