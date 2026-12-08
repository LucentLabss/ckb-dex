// Populates the numeric sort keys on documents written before they existed.
import { getDeployment } from "../../../shared/deployment.mjs";
import OrderModel, { OrderStatus } from "../models/order.js";
import TradeModel from "../models/trade.js";
import { RealtimeBroadcaster } from "./realtime.js";

export async function backfillSortKeys(): Promise<{ orders: number; trades: number }> {
  const orders = await OrderModel.updateMany(
    { $or: [{ priceValue: { $exists: false } }, { blockNum: { $exists: false } }, { txIdx: { $exists: false } }] },
    [{
      $set: {
        priceValue: { $convert: { input: "$pricePerToken", to: "decimal", onError: null, onNull: null } },
        blockNum: { $convert: { input: "$blockNumber", to: "long", onError: null, onNull: null } },
        txIdx: { $convert: { input: "$txIndex", to: "long", onError: null, onNull: null } },
      },
    }],
    { updatePipeline: true },
  );
  const trades = await TradeModel.updateMany(
    { blockNum: { $exists: false } },
    [{ $set: { blockNum: { $convert: { input: "$blockNumber", to: "long", onError: null, onNull: null } } } }],
    { updatePipeline: true },
  );
  return { orders: orders.modifiedCount, trades: trades.modifiedCount };
}

/**
 * Older databases allowed one trade per settlement transaction. Mongoose never drops indexes,
 * so remove that one or every batch settlement would fail to record its second trade.
 */
export async function dropUniqueSettlementIndex(): Promise<boolean> {
  const indexes = await TradeModel.collection.indexes().catch((error: { codeName?: string }) => {
    if (error.codeName === "NamespaceNotFound") return []; // no trades collection yet
    throw error;
  });
  const legacy = indexes.find((index) => index.name === "settlementTxHash_1" && index.unique);
  if (!legacy) return false;
  await TradeModel.collection.dropIndex(legacy.name!);
  return true;
}

const ACTIVE_STATUSES: OrderStatus[] = ["DISCOVERED", "LIVE", "RESERVED", "PENDING", "SETTLEMENT_SUBMITTED"];
const RETIRED_ORDER_IDS: string[] = [];

/** Marks open orders from retired DEX script or market config hashes as INVALID so they leave the orderbook. */
export async function cleanupObsoleteOrders(config: {
  dexOrderLockScript: { codeHash: string };
  ckbNetwork: string;
}): Promise<number> {
  const staleConditions: Record<string, unknown>[] = [
    { "lockScript.codeHash": { $ne: config.dexOrderLockScript.codeHash } },
  ];
  if (RETIRED_ORDER_IDS.length > 0) {
    staleConditions.push({ _id: { $in: RETIRED_ORDER_IDS } });
  }

  try {
    const deployment = getDeployment(config.ckbNetwork);
    if (deployment?.market?.marketHash) {
      staleConditions.push(
        { marketConfigHash: { $exists: false } },
        { marketConfigHash: { $ne: deployment.market.marketHash } },
      );
    }
  } catch {
    // No manifest for network; fall back to codeHash check only.
  }

  const res = await OrderModel.updateMany(
    { status: { $in: ACTIVE_STATUSES }, $or: staleConditions },
    { $set: { status: "INVALID", reservedUntil: null, pendingTxHash: null } },
  );
  return res.modifiedCount;
}

async function updateOrderStatusAndNotify(
  filter: Record<string, unknown>,
  orderId: string,
  status: OrderStatus,
): Promise<boolean> {
  const order = await OrderModel.findById(orderId, { xudtTypeHash: 1, ownerLockHash: 1 }).lean();
  if (!order) return false;

  const res = await OrderModel.updateOne(
    { _id: orderId, ...filter },
    { $set: { status, reservedUntil: null, pendingTxHash: null } },
  );
  if (res.modifiedCount === 0) return false;

  const realtime = RealtimeBroadcaster.getInstance();
  await Promise.allSettled([
    order.xudtTypeHash ? realtime.emitOrderbook(order.xudtTypeHash) : Promise.resolve(),
    order.ownerLockHash ? realtime.emitMakerOrders(order.ownerLockHash) : Promise.resolve(),
  ]);
  return true;
}

/** Marks a single active order as INVALID and notifies subscribed orderbook/maker channels. */
export async function invalidateOrder(orderId: string): Promise<boolean> {
  return updateOrderStatusAndNotify({ status: { $in: ACTIVE_STATUSES } }, orderId, "INVALID");
}

/** Restores an unspent INVALID order back to LIVE and notifies subscribed orderbook/maker channels. */
export async function restoreOrder(orderId: string): Promise<boolean> {
  return updateOrderStatusAndNotify(
    { status: "INVALID", spentAtBlock: { $exists: false } },
    orderId,
    "LIVE",
  );
}
