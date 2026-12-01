// Defines the immutable MongoDB projection for a confirmed settlement trade.
import mongoose, { Schema } from "mongoose";

export type TradeStatus = "CONFIRMED" | "REVERTED";

export interface TradeDocument {
  _id: string;
  settlementTxHash: string;
  buyOrderOutPoint: {
    txHash: string;
    index: string;
  };
  sellOrderOutPoint: {
    txHash: string;
    index: string;
  };
  buyerLockHash: string;
  sellerLockHash: string;
  xudtTypeHash: string;
  tokenAmount: string;
  price: string;
  paidCapacity: string;
  blockNumber: string;
  blockHash: string;
  confirmedAtBlock: string;
  /** V2 Trade fields */
  executedBase?: string;
  executedQuote?: string;
  makerFee?: string;
  takerFee?: string;
  treasuryLockHash?: string;
  isPartialFill?: boolean;
  /** Numeric copy of blockNumber so trades can be sorted and paged by the database. */
  blockNum?: number;
  /** REVERTED once the block that confirmed the settlement is reorged out. */
  status: TradeStatus;
  lastEventId: string;
  createdAt: Date;
  updatedAt: Date;
}

const OutPointSchema = new Schema(
  {
    txHash: { type: String, required: true, immutable: true },
    index: { type: String, required: true, immutable: true },
  },
  { _id: false },
);

export const TradeSchema = new Schema<TradeDocument>(
  {
    _id: { type: String, required: true, immutable: true },
    settlementTxHash: { type: String, required: true, immutable: true },
    buyOrderOutPoint: { type: OutPointSchema, required: true, immutable: true },
    sellOrderOutPoint: { type: OutPointSchema, required: true, immutable: true },
    buyerLockHash: { type: String, required: true, immutable: true },
    sellerLockHash: { type: String, required: true, immutable: true },
    xudtTypeHash: { type: String, required: true, immutable: true },
    tokenAmount: { type: String, required: true, immutable: true },
    price: { type: String, required: true, immutable: true },
    paidCapacity: { type: String, required: true, immutable: true },
    executedBase: { type: String },
    executedQuote: { type: String },
    makerFee: { type: String },
    takerFee: { type: String },
    treasuryLockHash: { type: String },
    isPartialFill: { type: Boolean, default: false },
    blockNumber: { type: String, required: true },
    blockHash: { type: String, required: true },
    confirmedAtBlock: { type: String, required: true },
    blockNum: { type: Number },
    status: { type: String, enum: ["CONFIRMED", "REVERTED"], required: true, default: "CONFIRMED" },
    lastEventId: { type: String, required: true },
  },
  { timestamps: true },
);

// Not unique: a batch settlement records one trade per buy/sell leg.
TradeSchema.index({ settlementTxHash: 1, _id: 1 });
TradeSchema.index({ "buyOrderOutPoint.txHash": 1, "buyOrderOutPoint.index": 1 });
TradeSchema.index({ "sellOrderOutPoint.txHash": 1, "sellOrderOutPoint.index": 1 });
TradeSchema.index({ xudtTypeHash: 1, status: 1, blockNum: -1, _id: 1 });
TradeSchema.index({ status: 1, blockNum: -1, _id: 1 });
TradeSchema.index({ sellerLockHash: 1, confirmedAtBlock: -1 });

const TradeModel = mongoose.model<TradeDocument>("Trade", TradeSchema);
export default TradeModel;