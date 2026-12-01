// Verifies the bot's two poll loops and its batched order liveness checks.
import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import DexOrderBot from "./index.js";
import OrderModel from "../models/order.js";
import ChainCheckpoint from "../models/checkpoint.js";

let mongod: MongoMemoryServer;
before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("bot-poll-loops"));
});
after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});
beforeEach(() => ChainCheckpoint.deleteMany({}));

/** A bot whose cycle steps are all no-ops unless overridden. */
function makeBot(overrides: Record<string, unknown> = {}) {
  const bot = Object.create(DexOrderBot.prototype) as any;
  const noop = async () => {};
  Object.assign(bot, {
    scanning: false,
    matching: false,
    pollTimers: [],
    init: noop,
    scanForPendingOrders: noop,
    sweepTrackedOrders: noop,
    retryFailSwaps: noop,
    refreshPendingPairOrders: noop,
    matchPendingOrders: noop,
    ...overrides,
  });
  return bot;
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

test("new orders keep being scanned while a match cycle is stuck", async () => {
  const stuck = gate();
  let scans = 0;
  const bot = makeBot({
    matchPendingOrders: () => stuck.opened,
    scanForPendingOrders: async () => { scans++; },
  });
  const match = bot.runMatchCycle();
  await bot.runScanCycle();
  await bot.runScanCycle();
  assert.equal(scans, 2);
  stuck.open();
  await match;
});

test("a reorg rollback waits for the running match cycle, and the next cycle waits for the rollback", async () => {
  await ChainCheckpoint.create([{ blockNumber: 100, blockHash: "0x100" }, { blockNumber: 90, blockHash: "0x90" }]);
  const stuck = gate();
  const rollback = gate();
  const events: string[] = [];
  let cycles = 0;
  const bot = makeBot({
    client: { getHeaderByNumberNoCache: async (n: number) => ({ hash: n === 90 ? "0x90" : "0xnew" }) },
    ingestionService: {
      ingest: async () => {
        events.push("rollback start");
        await rollback.opened;
        events.push("rollback end");
      },
    },
    matchPendingOrders: async () => {
      const cycle = ++cycles;
      events.push(`match ${cycle} start`);
      if (cycle === 1) await stuck.opened;
      events.push(`match ${cycle} end`);
    },
  });

  const first = bot.runMatchCycle();
  await settle();
  const reorg = bot.detectReorg();
  await settle();
  assert.deepEqual(events, ["match 1 start"]);

  stuck.open();
  await first;
  await settle();
  const second = bot.runMatchCycle();
  await settle();
  assert.deepEqual(events, ["match 1 start", "match 1 end", "rollback start"]);

  rollback.open();
  await Promise.all([reorg, second]);
  assert.deepEqual(events.slice(3), ["rollback end", "match 2 start", "match 2 end"]);
});

test("liveness is checked in batches of 8 and spent orders are reconciled one at a time", async (t) => {
  const tracked = Array.from({ length: 20 }, (_, i) => ({ outPoint: { index: i } }));
  t.mock.method(OrderModel, "find", async () => tracked);
  let checking = 0;
  let mostChecking = 0;
  let reconciling = 0;
  let mostReconciling = 0;
  const reconciled: number[] = [];
  const bot = makeBot({
    client: {
      getCellLive: async ({ index }: { index: number }) => {
        mostChecking = Math.max(mostChecking, ++checking);
        await new Promise((resolve) => setTimeout(resolve, 5));
        checking--;
        return index % 3 === 0 ? undefined : {};
      },
    },
    reconcileSpentOrder: async (order: (typeof tracked)[number]) => {
      mostReconciling = Math.max(mostReconciling, ++reconciling);
      await new Promise((resolve) => setTimeout(resolve, 5));
      reconciling--;
      reconciled.push(order.outPoint.index);
    },
  });
  delete bot.sweepTrackedOrders; // use the real one

  await bot.sweepTrackedOrders();

  assert.equal(mostChecking, 8);
  assert.equal(mostReconciling, 1);
  assert.deepEqual(reconciled, [0, 3, 6, 9, 12, 15, 18]);
});
