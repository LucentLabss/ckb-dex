// Declares the strongly typed runtime configuration and CKB script shapes used by the backend.
export type Hex = `0x${string}`;

export type HashType = "data" | "type" | "data1" | "data2"

export interface Script {
  codeHash: Hex;
  args: Hex;
  hashType: HashType;
}

export enum OrderType {"ASK", "BID"}

export type NODE_ENV = "production" | "development";

/** Which network entry in deployment/manifest.json to use. */
export type CkbNetwork = "devnet" | "testnet" | "mainnet";

export interface Config {
  mongodbUrl: string;
  ckbRpcUrl: string,
  ckbNetwork: CkbNetwork,
  enviroment: NODE_ENV,
  dexOrderLockScript: Script,
  internalBotToken: string,
  /** Blocks a transaction must be buried under before its events may change the projection. */
  confirmationDepth: number,
  port: number,
  apiVersion: number,
  botPollInterval?: number,
  /** Present only when LIQUIDITY_BOT_PRIVATE_KEY is set; enables the liquidity wallet. */
  liquidity?: LiquidityConfig,
}

export interface LiquidityConfig {
  /** Secp256k1 key of the funded liquidity wallet. Never logged. */
  privateKey: Hex;
  /** Distance of each quote from the reference price, in basis points. */
  spreadBps: number;
  /** Size of each standing quote, in token base units. */
  orderSize: bigint;
  /** A quote is replaced once it drifts this far (bps) from its target price. */
  requoteBps: number;
  intervalMs: number;
  /** CKB (shannons) the wallet always keeps free for fees and cancellations. */
  minCkbReserve: bigint;
  /** Price (shannons per base unit) used until the market has a first trade. */
  initialPrice?: number;
  /** Builds and logs every quote and cancel but never sends one. */
  dryRun: boolean;
  /** Largest shift (bps) of both quotes toward the side the wallet holds too little of. 0 turns it off. */
  skewBps: number;
  /**
   * A live quote with less than this percent of its size left is replaced. 100 replaces a quote after
   * any partial fill. A partly filled order cell is cut down to its minimum size, so it can only be
   * taken whole, or by a fill worth at least a payout cell, until it is replaced. 0 turns it off.
   */
  refillBelowPct: number;
  /** Minimum time between replacing partly filled quotes on one side. */
  refillCooldownMs: number;
}

export interface AppConfig {
  config: Config | undefined;
  getEnvironment: () => Promise<Config>;
}
export interface DexLockArgs {
  ownerLock: Script;
  orderType: OrderType;
  pricePerToken: bigint;
}
