import { ccc } from "@ckb-ccc/core";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MongoClient } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { createDeploymentClient, getAssetType, getDeployment } from "../../../shared/deployment.mjs";
import {
  ceilDiv,
  decodeDexV2MarketConfig,
  encodeDexV2MarketConfig,
  encodeDexV2Order,
  encodeDexV2RefundWitness,
} from "../../../shared/dex-v2-codec.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(here, "../..");
const repoDir = path.resolve(backendDir, "..");

const RPC = process.env.DEVNET_RPC_URL ?? "http://127.0.0.1:8114";
const TESTNET_RPC = process.env.TESTNET_RPC_URL ?? "https://testnet.ckb.dev";
const PORT = Number(process.env.E2E_PORT ?? 3999);
const WAIT_MS = Number(process.env.E2E_WAIT_MS ?? 150_000);

const CKB = 100_000_000n;
const PRICE = 100_000_000n; // shannons per token (1 CKB)
const SPREAD_BPS = 100n;
const ASK_PRICE = (PRICE * (10_000n + SPREAD_BPS)) / 10_000n;
const BID_PRICE = (PRICE * (10_000n - SPREAD_BPS)) / 10_000n;
const QUOTE_SIZE = 100n;
const COST_BUDGET = 100n * CKB;
const MAX_NETWORK_FEE = 10_000n;
const MAX_REFUND_FEE = 10_000n;

const started = Date.now();
const log = (...args: unknown[]) => console.log(`[${((Date.now() - started) / 1000).toFixed(0).padStart(4)}s]`, ...args);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(label: string, fn: () => Promise<T | undefined | null | false>, timeoutMs = WAIT_MS, everyMs = 1_500): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${label}`);
    await sleep(everyMs);
  }
}

async function rpcUp(): Promise<boolean> {
  try {
    const res = await fetch(RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "get_tip_block_number", params: [] }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

const cleanups: Array<() => Promise<void> | void> = [];
async function cleanup() {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn(); } catch (err) { console.error("cleanup failed:", (err as Error).message); }
  }
}

function killTree(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM") {
  if (!child.pid) return;
  try { process.kill(-child.pid, signal); } catch { /* already gone */ }
}

// ---------------------------------------------------------------------------------------------
// Chain setup
// ---------------------------------------------------------------------------------------------

async function ensureNode(logDir: string) {
  if (await rpcUp()) {
    log(`Using the devnet already running at ${RPC}`);
    return;
  }
  log("Starting `offckb node`…");
  const out = fs.openSync(path.join(logDir, "node.log"), "w");
  const node = spawn("offckb", ["node"], { detached: true, stdio: ["ignore", out, out] });
  cleanups.push(() => { killTree(node); });
  await waitFor("the devnet RPC", rpcUp, 90_000, 1_000);
  log("Devnet is up");
}

function offckbAccounts(): string[] {
  const text = execFileSync("offckb", ["accounts"], { encoding: "utf8" });
  const keys = [...text.matchAll(/privkey:\s*(0x[0-9a-fA-F]{64})/g)].map((m) => m[1]);
  if (keys.length < 5) throw new Error("Could not read the OffCKB test accounts");
  return keys;
}

function offckbSystemScripts(dir: string): Record<string, { script: any }> {
  const file = path.join(dir, "system-scripts.json");
  execFileSync("offckb", ["system-scripts", "--export-style", "ccc", "--network", "devnet", "-o", file], { stdio: "ignore" });
  return JSON.parse(fs.readFileSync(file, "utf8")).devnet;
}

/** The contract binaries live on testnet; fetch them (and check their hashes) so the devnet runs the exact deployed code. */
async function fetchContractCode(cacheDir: string, name: string, script: any): Promise<string> {
  fs.mkdirSync(cacheDir, { recursive: true });
  const cached = path.join(cacheDir, `${script.codeHash}.bin`);
  if (fs.existsSync(cached)) return ccc.hexFrom(fs.readFileSync(cached));
  const testnet = new ccc.ClientPublicTestnet({ url: TESTNET_RPC });
  const { outPoint } = script.cellDeps.find(({ cellDep }: any) => cellDep.depType === "code").cellDep;
  const cell = await testnet.getCellLive(outPoint, true);
  if (!cell) throw new Error(`The ${name} code cell is not live on testnet`);
  if (ccc.hashCkb(cell.outputData) !== script.codeHash) throw new Error(`The ${name} code on testnet does not match the manifest hash`);
  fs.writeFileSync(cached, ccc.bytesFrom(cell.outputData));
  return cell.outputData;
}

interface Chain {
  client: ccc.Client;
  deployment: any;
  tokenType: ccc.Script;
  admin: ccc.SignerCkbPrivateKey;
  issuer: ccc.SignerCkbPrivateKey;
  seller: ccc.SignerCkbPrivateKey;
  buyer: ccc.SignerCkbPrivateKey;
  botKey: string;
  bot: ccc.SignerCkbPrivateKey;
  skewKey: string;
  skewBot: ccc.SignerCkbPrivateKey;
}

async function setupChain(workDir: string): Promise<Chain> {
  const accounts = offckbAccounts();
  const system = offckbSystemScripts(workDir);
  const sys = (name: string) => system[name].script;
  const testnetDeployment = getDeployment("testnet");

  const bootstrapScripts = {
    Secp256k1Blake160: sys("secp256k1_blake160_sighash_all"),
    Secp256k1Multisig: sys("secp256k1_blake160_multisig_all"),
    NervosDao: sys("dao"),
    XUdt: sys("sudt"), // OffCKB has no xUDT; sUDT has the same cell layout and mint rule
    SUdt: sys("sudt"),
    // CCC also derives an anyone-can-pay address for every key, so the lookup needs an entry. OffCKB
    // has none; this placeholder matches no real cell, so balances are not double counted.
    AnyoneCanPay: { codeHash: "0x" + "11".repeat(32), hashType: "type", cellDeps: [] },
  };
  let client: ccc.Client = new ccc.ClientPublicTestnet({ url: RPC, fallbacks: [], scripts: bootstrapScripts as any });
  const genesisHash = (await client.getHeaderByNumberNoCache(0))!.hash;

  const [admin, issuer, seller, buyer] = accounts.slice(0, 4).map((key) => new ccc.SignerCkbPrivateKey(client, key));
  const lockOf = async (s: ccc.SignerCkbPrivateKey) => (await s.getRecommendedAddressObj()).script;
  const adminLock = await lockOf(admin);
  const issuerLock = await lockOf(issuer);

  const send = async (signer: ccc.SignerCkbPrivateKey, tx: ccc.Transaction, label: string) => {
    await tx.completeInputsByCapacity(signer);
    await tx.completeFeeBy(signer, 1_000);
    const hash = await signer.sendTransaction(tx);
    await client.waitTransaction(hash, 0, 120_000);
    log(`${label}: ${hash}`);
    return hash;
  };

  // 1. Deploy the contract code.
  const cacheDir = path.join(os.tmpdir(), "ckb-dex-e2e-code");
  const dexCode = await fetchContractCode(cacheDir, "DEX order lock", testnetDeployment.dex);
  const cfgCode = await fetchContractCode(cacheDir, "market config", testnetDeployment.knownScripts.DexMarketConfig);
  const codeHash = (data: string) => ccc.hashCkb(data);
  const deployTx = ccc.Transaction.from({
    outputs: [{ lock: adminLock }, { lock: adminLock }],
    outputsData: [dexCode, cfgCode],
  });
  const deployHash = await send(admin, deployTx, "Deployed DEX contracts");
  const codeDep = (index: number) => ({ cellDep: { outPoint: { txHash: deployHash, index }, depType: "code" } });
  const dexScript = { codeHash: codeHash(dexCode), hashType: "data2", cellDeps: [codeDep(0)] };
  const cfgScript = { codeHash: codeHash(cfgCode), hashType: "data2", cellDeps: [codeDep(1)] };

  // 2. The token (sUDT; the issuer's lock hash is its owner) and test funds.
  const tokenArgs = issuerLock.hash();
  const tokenType = ccc.Script.from({ ...sys("sudt"), args: tokenArgs });
  const botKey = `0x${randomBytes(32).toString("hex")}`;
  const bot = new ccc.SignerCkbPrivateKey(client, botKey);
  const botLock = await lockOf(bot);
  const sellerLock = await lockOf(seller);
  const skewKey = `0x${randomBytes(32).toString("hex")}`;
  const skewLock = await lockOf(new ccc.SignerCkbPrivateKey(client, skewKey));
  const mintTx = ccc.Transaction.from({
    outputs: [
      { lock: sellerLock, type: tokenType },
      { lock: botLock, type: tokenType },
      { lock: botLock, capacity: 6_000n * CKB },
      { lock: skewLock, type: tokenType },
      { lock: skewLock, capacity: 2_200n * CKB },
    ],
    outputsData: [ccc.numLeToBytes(1_000n, 16), ccc.numLeToBytes(1_000n, 16), "0x", ccc.numLeToBytes(1_000n, 16), "0x"],
  });
  mintTx.addCellDeps(sys("sudt").cellDeps.map(({ cellDep }: any) => cellDep));
  await send(issuer, mintTx, "Funded the seller, the bot and the skew-test wallet");

  // 3. The market cell (Type ID), admin and treasury being the admin account.
  const config = { ...testnetDeployment?.market?.config, admin: adminLock.hash(), treasury: adminLock.hash(), base: tokenType.hash(), quote: "0x" + "00".repeat(32) };
  const configData = encodeDexV2MarketConfig(config);
  const marketTx = ccc.Transaction.from({
    cellDeps: [cfgScript.cellDeps[0].cellDep],
    outputs: [{ lock: adminLock, type: { codeHash: cfgScript.codeHash, hashType: "data2", args: "0x" + "00".repeat(32) } }],
    outputsData: [configData],
  });
  marketTx.outputs[0].capacity += ccc.fixedPointFrom("5");
  await marketTx.completeInputsByCapacity(admin);
  const typeId = ccc.hashCkb(ccc.bytesConcat(marketTx.inputs[0].toBytes(), ccc.numLeToBytes(0, 8)));
  const marketType = { codeHash: cfgScript.codeHash, hashType: "data2", args: typeId };
  marketTx.outputs[0].type = ccc.Script.from(marketType);
  await marketTx.completeFeeBy(admin, 1_000);
  const marketHash = await admin.sendTransaction(marketTx);
  await client.waitTransaction(marketHash, 0, 120_000);
  log(`Created the TOKEN-CKB market: ${marketHash}`);

  const json = (v: unknown) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x)));
  const adminScript = { codeHash: adminLock.codeHash, hashType: adminLock.hashType, args: adminLock.args };
  const deployment = json({
    network: "devnet",
    genesisHash,
    client: "testnet",
    dex: dexScript,
    knownScripts: {
      ...bootstrapScripts,
      DexMarketConfig: cfgScript,
      TypeId: { codeHash: "0x00000000000000000000000000000000000000000000000000545950455f4944", hashType: "type", cellDeps: [] },
    },
    assets: [{ id: "demo", symbol: "LUCL", args: tokenArgs }],
    market: {
      id: "TOKEN-CKB",
      marketHash: ccc.Script.from(marketType).hash(),
      typeScript: marketType,
      cellDep: { outPoint: { txHash: marketHash, index: 0 }, depType: "code" },
      config: decodeDexV2MarketConfig(configData),
      adminLockScript: adminScript,
      treasuryLockScript: adminScript,
    },
  });

  // From here on, use a client pinned to the new deployment, exactly as the backend builds its own.
  client = createDeploymentClient(ccc, deployment, RPC);
  const rebind = (key: string) => new ccc.SignerCkbPrivateKey(client, key);
  return {
    client, deployment, tokenType,
    admin: rebind(accounts[0]), issuer: rebind(accounts[1]),
    seller: rebind(accounts[2]), buyer: rebind(accounts[3]),
    botKey, bot: rebind(botKey),
    skewKey, skewBot: rebind(skewKey),
  };
}

/** A copy of the backend whose manifest knows the devnet; the repository's own manifest stays untouched. */
function prepareWorkspace(dir: string, deployment: any): string {
  const backend = path.join(dir, "backend");
  fs.mkdirSync(backend, { recursive: true });
  fs.cpSync(path.join(backendDir, "src"), path.join(backend, "src"), {
    recursive: true,
    filter: (src) => !src.endsWith(".test.ts"),
  });
  for (const file of ["package.json", "tsconfig.json"]) fs.copyFileSync(path.join(backendDir, file), path.join(backend, file));
  fs.symlinkSync(path.join(backendDir, "node_modules"), path.join(backend, "node_modules"), "dir");
  fs.cpSync(path.join(repoDir, "shared"), path.join(dir, "shared"), { recursive: true });
  const manifest = JSON.parse(fs.readFileSync(path.join(repoDir, "deployment/manifest.json"), "utf8"));
  manifest.deployments.devnet = deployment;
  fs.mkdirSync(path.join(dir, "deployment"), { recursive: true });
  fs.writeFileSync(path.join(dir, "deployment/manifest.json"), JSON.stringify(manifest, null, 2));
  return backend;
}

// ---------------------------------------------------------------------------------------------
// Users: order transactions built the way the UI builds them
// ---------------------------------------------------------------------------------------------

class Users {
  constructor(private readonly chain: Chain) {}

  private get dex() { return this.chain.deployment.dex; }
  private get market() { return this.chain.deployment.market; }
  private get xudtDeps() { return this.chain.deployment.knownScripts.XUdt.cellDeps.map(({ cellDep }: any) => cellDep); }
  private get dexDeps() { return this.dex.cellDeps.map(({ cellDep }: any) => cellDep); }

  private dexLock(side: "BUY" | "SELL", owner: ccc.Script, amount: bigint, price: bigint) {
    const isBuy = side === "BUY";
    const offer = isBuy ? amount * price : amount;
    const feeReserve = isBuy ? ceilDiv(offer * 20n, 10_000n) : 0n;
    const quarter = ceilDiv(amount, 4n);
    const minFill = quarter > amount ? amount : quarter < 1n ? 1n : quarter;
    const args = encodeDexV2Order({
      side, kind: "LIMIT", owner: owner.hash(), market: this.market.marketHash,
      nonce: ccc.hexFrom(randomBytes(32)), priceNum: price, priceDen: 1n,
      initialBase: amount, remainingBase: amount, remainingOffer: offer, feeReserve,
      costBudget: COST_BUDGET, maxNetworkFee: MAX_NETWORK_FEE, maxRefundFee: MAX_REFUND_FEE,
      refundAfter: BigInt(Math.floor(Date.now() / 1000)) + 7n * 24n * 3600n, minFill,
    });
    return { lock: ccc.Script.from({ codeHash: this.dex.codeHash, hashType: this.dex.hashType, args }), feeReserve, offer };
  }

  /** Mirrors the UI: a sell holds the tokens, the cost budget and room for a partial-fill payout cell. */
  async sell(signer: ccc.SignerCkbPrivateKey, amount: bigint, price: bigint): Promise<string> {
    const { script: owner } = await signer.getRecommendedAddressObj();
    const { lock } = this.dexLock("SELL", owner, amount, price);
    const type = this.chain.tokenType;
    const occupied = ccc.CellOutput.from({ lock, type }, ccc.numLeToBytes(amount, 16)).capacity;
    const payout = ccc.CellOutput.from({ lock: owner }, "0x").capacity;
    const tx = ccc.Transaction.from({
      outputs: [{ lock, type, capacity: occupied + payout + COST_BUDGET }],
      outputsData: [ccc.numLeToBytes(amount, 16)],
    });
    tx.addCellDeps(this.dexDeps);
    tx.addCellDeps(this.xudtDeps);
    await tx.completeInputsByUdt(signer, type);
    const inBalance = await tx.getInputsUdtBalance(this.chain.client, type);
    const outBalance = tx.getOutputsUdtBalance(type);
    if (inBalance < outBalance) throw new Error("not enough tokens");
    if (inBalance > outBalance) tx.addOutput({ lock: owner, type }, ccc.numLeToBytes(inBalance - outBalance, 16));
    await tx.completeInputsByCapacity(signer);
    await tx.completeFeeBy(signer, 1_000);
    return signer.sendTransaction(tx);
  }

  /** Mirrors the UI: a buy holds the payment, fee reserve, cost budget and room for a token payout cell. */
  async buy(signer: ccc.SignerCkbPrivateKey, amount: bigint, price: bigint): Promise<string> {
    const { script: owner } = await signer.getRecommendedAddressObj();
    const { lock, feeReserve, offer } = this.dexLock("BUY", owner, amount, price);
    const occupied = ccc.CellOutput.from({ lock }, "0x").capacity;
    const tokenPayout = ccc.CellOutput.from({ lock: owner, type: this.chain.tokenType }, ccc.numLeToBytes(amount, 16)).capacity;
    const tx = ccc.Transaction.from({
      outputs: [{ lock, capacity: occupied + tokenPayout + COST_BUDGET + offer + feeReserve }],
      outputsData: ["0x"],
    });
    tx.addCellDeps(this.dexDeps);
    await tx.completeInputsByCapacity(signer);
    await tx.completeFeeBy(signer, 1_000);
    return signer.sendTransaction(tx);
  }

  async cancel(signer: ccc.SignerCkbPrivateKey, outPoint: { txHash: string; index: string }): Promise<string> {
    const cell = await this.chain.client.getCellLive({ txHash: outPoint.txHash, index: outPoint.index }, true);
    if (!cell) throw new Error("the order cell is already spent");
    const { script: owner } = await signer.getRecommendedAddressObj();
    const tx = ccc.Transaction.from({
      inputs: [{ previousOutput: cell.outPoint }],
      outputs: [{ capacity: cell.cellOutput.capacity, lock: owner, type: cell.cellOutput.type }],
      outputsData: [cell.outputData],
    });
    tx.addCellDeps(this.dexDeps);
    tx.addCellDeps(this.xudtDeps);
    tx.setWitnessArgs(0, { lock: encodeDexV2RefundWitness({ action: "CANCEL", refundOutputIndex: 0, refundFee: 0n }) });
    await tx.completeInputsAddOne(signer);
    await tx.completeInputsByCapacity(signer);
    await tx.completeFeeBy(signer, 1_000);
    return signer.sendTransaction(tx);
  }
}

// ---------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------

interface Result { name: string; ok: boolean; detail: string }
const results: Result[] = [];
/** Set once the backend and database are up; prints what the book and the backend looked like when a scenario failed. */
let diagnose: (() => Promise<void>) | undefined;

async function scenario(name: string, fn: () => Promise<string | void>) {
  log(`▶ ${name}`);
  try {
    const detail = (await fn()) ?? "";
    results.push({ name, ok: true, detail });
    log(`✔ ${name}${detail ? ` — ${detail}` : ""}`);
  } catch (err) {
    results.push({ name, ok: false, detail: (err as Error).message });
    log(`✘ ${name} — ${(err as Error).message}`);
    try { await diagnose?.(); } catch (e) { console.error("diagnostics failed:", (e as Error).message); }
  }
}

async function main() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "ckb-dex-e2e-"));
  cleanups.push(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const logDir = process.env.E2E_LOG_DIR ?? path.join(workDir, "logs");
  fs.mkdirSync(logDir, { recursive: true });
  log(`Logs: ${logDir}`);

  await ensureNode(logDir);
  const chain = await setupChain(workDir);
  const users = new Users(chain);
  const { client, tokenType } = chain;

  const botLockHash = (await chain.bot.getRecommendedAddressObj()).script.hash();
  const sellerLockHash = (await chain.seller.getRecommendedAddressObj()).script.hash();
  const buyerLockHash = (await chain.buyer.getRecommendedAddressObj()).script.hash();
  const botAddress = (await chain.bot.getRecommendedAddressObj()).toString();
  log(`Bot wallet ${botAddress}`);

  const tokenBalance = async (signer: ccc.SignerCkbPrivateKey) => {
    let total = 0n;
    for await (const cell of signer.findCells({ script: tokenType }, true)) total += ccc.udtBalanceFrom(cell.outputData);
    return total;
  };

  // One Mongo server for all phases (each phase gets its own database), and one backend copy.
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  cleanups.push(() => void mongo.stop());
  const mongoClient = await new MongoClient(mongo.getUri("e2e")).connect();
  cleanups.push(() => mongoClient.close());
  const backendCopy = prepareWorkspace(path.join(workDir, "app"), chain.deployment);

  const baseEnv = (extra: Record<string, string>) => ({
    LIQUIDITY_SPREAD_BPS: String(SPREAD_BPS), LIQUIDITY_ORDER_SIZE: String(QUOTE_SIZE),
    LIQUIDITY_INITIAL_PRICE: String(PRICE), LIQUIDITY_INTERVAL_MS: "3000",
    LIQUIDITY_REFILL_COOLDOWN_MS: "1000",
    ...extra,
  });

  const startPhase = async (name: string, env: Record<string, string>) => {
    const dbName = `e2e-${name}`;
    const logFile = path.join(logDir, `backend-${name}.log`);
    const out = fs.openSync(logFile, "w");
    const child = spawn(path.join(backendDir, "node_modules/.bin/tsx"), ["src/index.ts"], {
      cwd: backendCopy,
      detached: true,
      stdio: ["ignore", out, out],
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME,
        NODE_OPTIONS: "--dns-result-order=ipv4first --no-network-family-autoselection",
        NODE_ENV: "development", PORT: String(PORT),
        CKB_NETWORK: "devnet", CKB_RPC_URL: RPC, MONGO_DB_URL: mongo.getUri(dbName),
        INTERNAL_BOT_TOKEN: randomBytes(32).toString("hex"),
        CONFIRMATION_DEPTH: "2", BOT_POLL_INTERVAL_MS: "2000",
        ...env,
      },
    });
    let exited: number | null = null;
    const done = new Promise<void>((resolve) => child.on("exit", (code) => { exited = code ?? -1; resolve(); }));
    cleanups.push(() => killTree(child));
    const text = () => fs.readFileSync(logFile, "utf8");
    const tail = () => text().split("\n").slice(-40).join("\n");
    const alive = () => { if (exited !== null) throw new Error(`The backend exited (${exited}):\n${tail()}`); };
    await waitFor(`the ${name} backend to start`, async () => { alive(); return /Liquidity wallet active/.test(text()); }, 90_000);
    log(`Backend (${name}) is up`);
    return {
      name, logFile, text, tail, alive,
      orders: mongoClient.db(dbName).collection<any>("orders"),
      trades: mongoClient.db(dbName).collection<any>("trades"),
      async stop() { killTree(child); await Promise.race([done, sleep(10_000)]); },
    };
  };
  type Phase = Awaited<ReturnType<typeof startPhase>>;

  // ---------------------------------------------------------------------------------------
  // Phase 1: dry run. The wallet builds its quotes but must not send a thing.
  // ---------------------------------------------------------------------------------------
  await scenario("Dry run builds the quotes but sends nothing", async () => {
    const tokensBefore = await tokenBalance(chain.bot);
    const ckbBefore = await chain.bot.getBalance();
    const phase = await startPhase("dry", baseEnv({ LIQUIDITY_BOT_PRIVATE_KEY: chain.botKey, LIQUIDITY_DRY_RUN: "true" }));
    try {
      await waitFor("the dry-run notices", async () => {
        phase.alive();
        const t = phase.text();
        return /dry run: would place a sell quote/.test(t) && /dry run: would place a buy quote/.test(t);
      }, 120_000);
      await sleep(9_000); // a few more cycles: it must stay quiet
      const t = phase.text();
      assert(/dry-run mode/.test(t), "no dry-run warning at start-up");
      assert(!/LiquidityMaker placed/.test(t), "the dry run placed a quote");
      assert((await phase.orders.countDocuments({ ownerLockHash: botLockHash })) === 0, "the dry run created orders");
      assert((await tokenBalance(chain.bot)) === tokensBefore, "the bot's tokens moved");
      assert((await chain.bot.getBalance()) === ckbBefore, "the bot's CKB moved");
      const wouldPlace = t.split("\n").filter((l) => /dry run: would place/.test(l));
      return wouldPlace.map((l) => l.replace(/^.*would place a /, "")).join("; ");
    } finally {
      await phase.stop();
    }
  });

  // ---------------------------------------------------------------------------------------
  // Phase 2: the main run.
  // ---------------------------------------------------------------------------------------
  const main = await startPhase("main", baseEnv({ LIQUIDITY_BOT_PRIVATE_KEY: chain.botKey }));
  const { orders, trades, alive } = main;
  const backendLog = main.logFile;
  const backendTail = main.tail;

  const who = (hash: string) => (hash === botLockHash ? "bot" : hash === sellerLockHash ? "seller" : hash === buyerLockHash ? "buyer" : hash.slice(0, 8));
  diagnose = async () => {
    const open = await orders.find({ status: { $nin: ["FILLED", "CANCELED", "ORPHANED", "INVALID"] } }).toArray();
    console.log("  --- open orders ---");
    for (const o of open) {
      console.log(`  ${o._id.slice(0, 12)}… ${who(o.ownerLockHash)} ${o.direction} ${o.status} remaining=${o.remainingBase} price=${o.pricePerToken} capacity=${ccc.fixedPointToString(BigInt(o.capacity))} CKB`);
    }
    console.log("  --- trades ---");
    for (const t of await trades.find({}).toArray()) console.log(`  ${t.status} ${t.tokenAmount} @ ${t.price} seller=${who(t.sellerLockHash)} buyer=${who(t.buyerLockHash)}`);
    console.log("  --- backend log (tail) ---");
    console.log(backendTail().split("\n").map((l) => "  " + l).join("\n"));
  };

  const live = (filter: object) => orders.findOne({ status: "LIVE", ...filter });
  const tradeWith = (filter: object) => trades.findOne({ status: "CONFIRMED", ...filter });
  const confirmedTrades = () => trades.find({ status: "CONFIRMED" }).toArray();
  const orderOf = async (txHash: string) => waitFor(`order ${txHash.slice(0, 10)} to be indexed`, async () => { alive(); return orders.findOne({ _id: `${txHash}:0` }); });

  const firstQuotes: { ask?: string; bid?: string } = {};
  await scenario("The bot quotes both sides on an empty book", async () => {
    const ask = await waitFor("the bot's sell quote", async () => { alive(); return live({ ownerLockHash: botLockHash, direction: "ASK" }); });
    const bid = await waitFor("the bot's buy quote", async () => { alive(); return live({ ownerLockHash: botLockHash, direction: "BID" }); });
    assert(BigInt(ask.pricePerToken) === ASK_PRICE, `sell quote at ${ask.pricePerToken}, expected ${ASK_PRICE}`);
    assert(BigInt(bid.pricePerToken) === BID_PRICE, `buy quote at ${bid.pricePerToken}, expected ${BID_PRICE}`);
    assert(ask.remainingBase === String(QUOTE_SIZE), `sell quote size ${ask.remainingBase}`);
    firstQuotes.ask = ask._id;
    firstQuotes.bid = bid._id;
    return `sell ${ask.remainingBase} @ ${ask.pricePerToken}, buy @ ${bid.pricePerToken}`;
  });

  await scenario("Two users still trade with each other (50 for 50) while the bot quotes", async () => {
    const before = await tokenBalance(chain.buyer);
    const sellTx = await users.sell(chain.seller, 50n, PRICE);
    await orderOf(sellTx);
    await waitFor("the sell order to go LIVE", async () => orders.findOne({ _id: `${sellTx}:0`, status: "LIVE" }));
    await users.buy(chain.buyer, 50n, PRICE);
    const trade = await waitFor("the user trade", async () => { alive(); return tradeWith({ sellerLockHash, buyerLockHash, tokenAmount: "50" }); });
    assert(BigInt(trade.price) === PRICE, `traded at ${trade.price}`);
    await waitFor("the buyer's tokens", async () => (await tokenBalance(chain.buyer)) - before === 50n);
    return `settled ${trade.settlementTxHash.slice(0, 12)}…, buyer +50 tokens`;
  });

  await scenario("A 35 buy partially fills a 50 sell, then a 15 buy finishes it", async () => {
    const before = await tokenBalance(chain.buyer);
    const sellTx = await users.sell(chain.seller, 50n, PRICE);
    await waitFor("the sell order to go LIVE", async () => orders.findOne({ _id: `${sellTx}:0`, status: "LIVE" }));
    await users.buy(chain.buyer, 35n, PRICE);
    await waitFor("the 35 trade", async () => { alive(); return tradeWith({ sellerLockHash, buyerLockHash, tokenAmount: "35" }); });
    const rest = await waitFor("the 15 remainder to be LIVE", async () => live({ ownerLockHash: sellerLockHash, remainingBase: "15" }));
    await users.buy(chain.buyer, 15n, PRICE);
    await waitFor("the 15 trade", async () => { alive(); return tradeWith({ sellerLockHash, buyerLockHash, tokenAmount: "15" }); });
    await waitFor("the buyer's tokens", async () => (await tokenBalance(chain.buyer)) - before === 50n);
    return `remainder ${rest._id.slice(0, 12)}… filled; buyer +50 tokens`;
  });

  await scenario("A user can cancel a resting order", async () => {
    const tx = await users.buy(chain.buyer, 10n, PRICE / 2n);
    const doc = await waitFor("the order to go LIVE", async () => orders.findOne({ _id: `${tx}:0`, status: "LIVE" }));
    await users.cancel(chain.buyer, doc.outPoint);
    await waitFor("the order to show CANCELED", async () => { alive(); return orders.findOne({ _id: doc._id, status: "CANCELED" }); });
    return "CANCELED";
  });

  await scenario("With no sellers on the book, a user's buy is settled against the bot's quote", async () => {
    const buyerBefore = await tokenBalance(chain.buyer);
    await users.buy(chain.buyer, 30n, ASK_PRICE);
    const trade = await waitFor("the trade against the bot", async () => { alive(); return tradeWith({ sellerLockHash: botLockHash, buyerLockHash, tokenAmount: "30" }); });
    assert(BigInt(trade.price) === ASK_PRICE, `traded at ${trade.price}, expected the bot's ask ${ASK_PRICE}`);
    await waitFor("the buyer's tokens", async () => (await tokenBalance(chain.buyer)) - buyerBefore === 30n);
    return `buyer +30 tokens at ${trade.price}`;
  });

  await scenario("With no buyers on the book, a user's sell is settled against the bot's quote", async () => {
    const sellerBefore = await tokenBalance(chain.seller);
    await users.sell(chain.seller, 30n, BID_PRICE);
    const trade = await waitFor("the trade against the bot", async () => { alive(); return tradeWith({ sellerLockHash, buyerLockHash: botLockHash, tokenAmount: "30" }); });
    assert(BigInt(trade.price) === BID_PRICE, `traded at ${trade.price}, expected the bot's bid ${BID_PRICE}`);
    const sellerAfter = await tokenBalance(chain.seller);
    assert(sellerBefore - sellerAfter === 30n, `seller tokens moved by ${sellerBefore - sellerAfter}`);
    return `seller -30 tokens at ${trade.price}`;
  });

  await scenario("Partly filled quotes are replaced at full size, on both sides", async () => {
    const ask = await waitFor("a fresh full-size sell quote", async () => {
      alive();
      return live({ ownerLockHash: botLockHash, direction: "ASK", remainingBase: String(QUOTE_SIZE), _id: { $ne: firstQuotes.ask } });
    });
    const bid = await waitFor("a fresh full-size buy quote", async () => {
      alive();
      return live({ ownerLockHash: botLockHash, direction: "BID", remainingBase: String(QUOTE_SIZE), _id: { $ne: firstQuotes.bid } });
    });
    const oldAsk = await orders.findOne({ _id: firstQuotes.ask });
    assert(oldAsk && oldAsk.status !== "LIVE", `the first sell quote is still ${oldAsk?.status}`);
    assert(BigInt(ask.pricePerToken) === ASK_PRICE && BigInt(bid.pricePerToken) === BID_PRICE, "the new quotes moved off the reference price");
    return `new quotes ${ask._id.slice(0, 12)}… and ${bid._id.slice(0, 12)}…`;
  });

  await scenario("The replaced quote settles the next user straight away", async () => {
    const before = await tokenBalance(chain.buyer);
    await users.buy(chain.buyer, 20n, ASK_PRICE);
    await waitFor("the second trade against the bot's sell quote", async () => { alive(); return tradeWith({ sellerLockHash: botLockHash, buyerLockHash, tokenAmount: "20" }); });
    await waitFor("the buyer's tokens", async () => (await tokenBalance(chain.buyer)) - before === 20n);
    return "buyer +20 tokens";
  });

  await scenario("When the market price moves, the bot reprices both quotes", async () => {
    // A trade inside the spread (between the bid and the ask) moves the last trade price by 0.8%.
    const moved = (PRICE * 1_008n) / 1_000n;
    // Wait for the previous partial fill's replacement quotes to settle in, so there are exactly two.
    const stale = await waitFor("two full-size live quotes", async () => {
      alive();
      const quotes = await orders.find({ ownerLockHash: botLockHash, status: "LIVE", remainingBase: String(QUOTE_SIZE) }).toArray();
      return quotes.length === 2 && new Set(quotes.map((q) => q.direction)).size === 2 ? quotes : undefined;
    });
    await users.sell(chain.seller, 20n, moved);
    await waitFor("the sell order to go LIVE", async () => orders.findOne({ ownerLockHash: sellerLockHash, pricePerToken: String(moved), status: "LIVE" }));
    await users.buy(chain.buyer, 20n, moved);
    await waitFor("the trade at the new price", async () => { alive(); return tradeWith({ sellerLockHash, buyerLockHash, tokenAmount: "20", price: String(moved) }); });
    const wantAsk = (moved * (10_000n + SPREAD_BPS)) / 10_000n;
    const wantBid = (moved * (10_000n - SPREAD_BPS)) / 10_000n;
    const near = (a: string, want: bigint) => { const d = BigInt(a) - want; return d >= -1n && d <= 1n; };
    const ask = await waitFor("the repriced sell quote", async () => {
      alive();
      const q = await live({ ownerLockHash: botLockHash, direction: "ASK" });
      return q && near(q.pricePerToken, wantAsk) ? q : undefined;
    });
    const bid = await waitFor("the repriced buy quote", async () => {
      alive();
      const q = await live({ ownerLockHash: botLockHash, direction: "BID" });
      return q && near(q.pricePerToken, wantBid) ? q : undefined;
    });
    for (const old of stale) {
      const now = await orders.findOne({ _id: old._id });
      assert(now.status !== "LIVE", `the old quote ${old._id.slice(0, 12)}… is still LIVE`);
    }
    return `sell ${ask.pricePerToken}, buy ${bid.pricePerToken} (was ${ASK_PRICE} / ${BID_PRICE})`;
  });

  await scenario("The bot never trades with itself", async () => {
    const all = await confirmedTrades();
    const wash = all.filter((t) => t.sellerLockHash === botLockHash && t.buyerLockHash === botLockHash);
    assert(wash.length === 0, `${wash.length} wash trade(s)`);
    return `${all.length} trades, none bot-to-bot`;
  });

  await scenario("The backend stayed healthy", async () => {
    alive();
    const text = fs.readFileSync(backendLog, "utf8");
    const bad = text.split("\n").filter((line) => /LiquidityMaker (cycle failed|: could not)|Fatal|UnhandledPromise/.test(line));
    assert(bad.length === 0, `problems in the backend log:\n${bad.slice(0, 8).join("\n")}`);
    const placed = text.split("\n").filter((line) => /LiquidityMaker placed/.test(line)).length;
    return `${placed} quote(s) placed by the bot`;
  });

  await main.stop();

  // ---------------------------------------------------------------------------------------
  // Phase 3: inventory skew. A wallet holding more CKB than tokens should quote higher.
  // ---------------------------------------------------------------------------------------
  await scenario("Inventory skew shifts the quotes toward the side the wallet is short of", async () => {
    const skewBps = 300n;
    const tokens = await tokenBalance(chain.skewBot);
    const free = await chain.skewBot.getBalance();
    const reserve = 200n * CKB;
    const tokenValue = Number(tokens) * Number(PRICE);
    const share = tokenValue / (tokenValue + Number(free - reserve));
    const centre = Number(PRICE) * (1 + ((0.5 - share) * 2 * Number(skewBps)) / 10_000);
    const wantAsk = Math.round(centre * (1 + Number(SPREAD_BPS) / 10_000));
    const wantBid = Math.round(centre * (1 - Number(SPREAD_BPS) / 10_000));
    const phase = await startPhase("skew", baseEnv({ LIQUIDITY_BOT_PRIVATE_KEY: chain.skewKey, LIQUIDITY_SKEW_BPS: String(skewBps) }));
    try {
      const priceOf = async (kind: "sell" | "buy") => {
        const line = await waitFor(`the ${kind} quote`, async () => {
          phase.alive();
          return phase.text().split("\n").find((l) => l.includes(`LiquidityMaker placed a ${kind} quote`));
        }, 120_000);
        return Number(/@ (\d+)\//.exec(line)![1]);
      };
      const ask = await priceOf("sell");
      const bid = await priceOf("buy");
      assert(Math.abs(ask - wantAsk) <= 2, `sell quote ${ask}, expected about ${wantAsk}`);
      assert(Math.abs(bid - wantBid) <= 2, `buy quote ${bid}, expected about ${wantBid}`);
      assert(ask > Number(ASK_PRICE) && bid > Number(BID_PRICE), "the quotes did not move up for a wallet short of tokens");
      return `token share ${(share * 100).toFixed(0)}% → sell ${ask}, buy ${bid} (unskewed ${ASK_PRICE} / ${BID_PRICE})`;
    } finally {
      await phase.stop();
    }
  });

  const lines = liquidityLines(fs.readFileSync(backendLog, "utf8"));
  log("Backend LiquidityMaker log lines:");
  for (const line of lines) console.log("   ", line);
}

function liquidityLines(all: string): string[] {
  return all.split("\n").filter((line) => /LiquidityMaker/.test(line)).slice(0, 40);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

main()
  .catch((err) => {
    console.error(err);
    results.push({ name: "setup", ok: false, detail: (err as Error).message });
  })
  .finally(async () => {
    await cleanup();
    const failed = results.filter((r) => !r.ok);
    console.log("\n=== Results ===");
    for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
    console.log(`\n${results.length - failed.length}/${results.length} passed`);
    process.exit(failed.length > 0 ? 1 : 0);
  });
