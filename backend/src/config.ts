// Loads, validates, and supplies runtime configuration for the backend service.
import AppError from "./services/error.js";
import { Config, AppConfig, NODE_ENV, Hex, HashType, CkbNetwork, LiquidityConfig } from "./types/index.js";
import * as dotenv from "dotenv";
import { getDeployment, assertDexConfiguration } from "../../shared/deployment.mjs";

dotenv.config();

const VALID_HASH_TYPES: HashType[] = ["data", "type", "data1", "data2"];
const VALID_CKB_NETWORKS: CkbNetwork[] = ["devnet", "testnet", "mainnet"];
const DEFAULT_CONFIG = {
    mongodbUrl: "mongodb://127.0.0.1:27017/ckb-dex",
    ckbRpcUrl: "https://testnet.ckb.dev",
    port: 3000,
    apiVersion: 1,
    confirmationDepth: 10,
    enviroment: "development" as const,
    dexScriptHashType: "type" as const,
    dexScriptArgs: "0x" as Hex,
    botPollInterval: 15_000,
};

function requireEnv(name: string, value: string | undefined, fallback?: string): string {
    if (value == undefined || value.trim() === "") {
        if (fallback !== undefined) {
            return fallback;
        }

        throw new AppError(500, `Missing required environment variable: ${name}`);
    }

    return value;
}

const MIN_INTERNAL_TOKEN_LENGTH = 32;
const REJECTED_INTERNAL_TOKENS = new Set([
    "dev-internal-bot-token",
    "dev-token",
    "changeme",
    "change-me",
    "secret",
    "password",
    "token",
]);

/** The ingestion token gates writes to the order projection, so it must be set and non-trivial. */
export function parseInternalBotToken(value: string | undefined): string {
    const token = value?.trim() ?? "";
    if (token === "") {
        throw new AppError(500, "Missing required environment variable: INTERNAL_BOT_TOKEN");
    }
    if (REJECTED_INTERNAL_TOKENS.has(token.toLowerCase()) || /^(.)\1*$/.test(token)) {
        throw new AppError(500, "INTERNAL_BOT_TOKEN must not be a default or placeholder value");
    }
    if (token.length < MIN_INTERNAL_TOKEN_LENGTH) {
        throw new AppError(500, `INTERNAL_BOT_TOKEN must be at least ${MIN_INTERNAL_TOKEN_LENGTH} characters`);
    }
    return token;
}

function parseInteger(name: string, value: string | undefined, fallback?: number): number {
    if (value == undefined || value.trim() === "") {
        if (fallback !== undefined) {
            return fallback;
        }

        throw new AppError(500, `Invalid integer value for ${name}`);
    }

    const parsed = Number(value);

    if (!Number.isInteger(parsed) || parsed <= 0) {
        if (fallback !== undefined) {
            return fallback;
        }

        throw new AppError(500, `Invalid integer value for ${name}`);
    }

    return parsed;
}

function parseNodeEnv(value: string | undefined): NODE_ENV {
    if (value === "production" || value === "development") {
        return value;
    }

    return DEFAULT_CONFIG.enviroment;
}

function parseHashType(name: string, value: string | undefined): HashType {
    const parsedValue = requireEnv(name, value, DEFAULT_CONFIG.dexScriptHashType);

    if (!VALID_HASH_TYPES.includes(parsedValue as HashType)) {
        throw new AppError(500, `Invalid hash type for ${name}`);
    }

    return parsedValue as HashType;
}

/** Like parseInteger, but 0 is a real value (it switches a setting off) and a bad value is an error. */
function parseNonNegativeInteger(name: string, value: string | undefined, fallback: number): number {
    if (value == undefined || value.trim() === "") return fallback;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 0) {
        throw new AppError(500, `${name} must be a non-negative integer`);
    }
    return parsed;
}

/** The liquidity wallet is opt-in: it exists only when its private key is set and not switched off. */
export function parseLiquidityConfig(envs: NodeJS.ProcessEnv): LiquidityConfig | undefined {
    const privateKey = envs.LIQUIDITY_BOT_PRIVATE_KEY?.trim();
    if (!privateKey) return undefined;
    if (envs.LIQUIDITY_BOT_ENABLED?.trim().toLowerCase() === "false") return undefined;
    if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
        throw new AppError(500, "LIQUIDITY_BOT_PRIVATE_KEY must be 0x followed by 64 hex characters");
    }

    const spreadBps = parseInteger("LIQUIDITY_SPREAD_BPS", envs.LIQUIDITY_SPREAD_BPS, 100);
    if (spreadBps >= 10_000) {
        throw new AppError(500, "LIQUIDITY_SPREAD_BPS must be below 10000");
    }
    const initialPrice = envs.LIQUIDITY_INITIAL_PRICE?.trim() ? Number(envs.LIQUIDITY_INITIAL_PRICE) : undefined;
    if (initialPrice !== undefined && !(initialPrice > 0)) {
        throw new AppError(500, "LIQUIDITY_INITIAL_PRICE must be a positive number");
    }

    const skewBps = parseNonNegativeInteger("LIQUIDITY_SKEW_BPS", envs.LIQUIDITY_SKEW_BPS, 0);
    if (skewBps >= 10_000) {
        throw new AppError(500, "LIQUIDITY_SKEW_BPS must be below 10000");
    }
    const refillBelowPct = parseNonNegativeInteger("LIQUIDITY_REFILL_BELOW_PCT", envs.LIQUIDITY_REFILL_BELOW_PCT, 100);
    if (refillBelowPct > 100) {
        throw new AppError(500, "LIQUIDITY_REFILL_BELOW_PCT must be between 0 and 100");
    }

    return {
        privateKey: privateKey as Hex,
        spreadBps,
        orderSize: BigInt(parseInteger("LIQUIDITY_ORDER_SIZE", envs.LIQUIDITY_ORDER_SIZE, 100)),
        requoteBps: parseInteger("LIQUIDITY_REQUOTE_BPS", envs.LIQUIDITY_REQUOTE_BPS, 50),
        intervalMs: parseInteger("LIQUIDITY_INTERVAL_MS", envs.LIQUIDITY_INTERVAL_MS, 10_000),
        minCkbReserve: BigInt(parseInteger("LIQUIDITY_MIN_CKB_RESERVE", envs.LIQUIDITY_MIN_CKB_RESERVE, 200)) * 100_000_000n,
        initialPrice,
        dryRun: envs.LIQUIDITY_DRY_RUN?.trim().toLowerCase() === "true",
        skewBps,
        refillBelowPct,
        refillCooldownMs: parseNonNegativeInteger("LIQUIDITY_REFILL_COOLDOWN_MS", envs.LIQUIDITY_REFILL_COOLDOWN_MS, 60_000),
    };
}

function parseCkbNetwork(value: string | undefined): CkbNetwork {
    if (value == undefined || value.trim() === "") {
        return "testnet";
    }

    if (!VALID_CKB_NETWORKS.includes(value as CkbNetwork)) {
        throw new AppError(500, `Invalid CKB_NETWORK "${value}" (expected devnet, testnet or mainnet)`);
    }

    return value as CkbNetwork;
}

export default class AppConfiguration implements AppConfig {
    config: Config | undefined;
    constructor() {
        this.config = undefined;
    }

    async getEnvironment(): Promise<Config> {
        const envs = process.env;
        if (envs == undefined) {
            throw (new AppError(500, "Unable to access OS environment variables"));
        }

        const network = parseCkbNetwork(envs.CKB_NETWORK);
        const deployment = getDeployment(network);
        const dexOrderLockScript = {
            codeHash: deployment.dex.codeHash,
            hashType: deployment.dex.hashType,
            args: "0x" as Hex,
        };
        // Legacy env values may match, but may not override the manifest.
        assertDexConfiguration(deployment, {
            codeHash: (envs.CKB_DEX_SCRIPT_CODE_HASH ?? envs.CKD_DEX_SCRIPT_CODE_HASH ?? deployment.dex.codeHash) as Hex,
            hashType: envs.CKB_DEX_SCRIPT_HASH_TYPE
                ? parseHashType("CKB_DEX_SCRIPT_HASH_TYPE", envs.CKB_DEX_SCRIPT_HASH_TYPE)
                : deployment.dex.hashType,
            args: (envs.CKB_DEX_SCRIPT_ARGS ?? "0x") as Hex,
        });

        this.config = {
            mongodbUrl: requireEnv("MONGO_DB_URL", envs.MONGO_DB_URL, DEFAULT_CONFIG.mongodbUrl),
            dexOrderLockScript,
            ckbNetwork: network,
            enviroment: parseNodeEnv(envs.NODE_ENV),
            port: parseInteger("PORT", envs.PORT, DEFAULT_CONFIG.port),
            ckbRpcUrl: requireEnv("CKB_RPC_URL", envs.CKB_RPC_URL, DEFAULT_CONFIG.ckbRpcUrl),
            internalBotToken: parseInternalBotToken(envs.INTERNAL_BOT_TOKEN),
            apiVersion: parseInteger("API_VERSION", envs.API_VERSION, DEFAULT_CONFIG.apiVersion),
            confirmationDepth: parseInteger("CONFIRMATION_DEPTH", envs.CONFIRMATION_DEPTH, DEFAULT_CONFIG.confirmationDepth),
            botPollInterval: parseInteger("BOT_POLL_INTERVAL_MS", envs.BOT_POLL_INTERVAL_MS, DEFAULT_CONFIG.botPollInterval),
            liquidity: parseLiquidityConfig(envs),
        };

        return this.config;
    }
}

