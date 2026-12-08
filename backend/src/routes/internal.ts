// Accepts authenticated, schema-validated domain events emitted by the chain-indexing bot.
import { Router, Request, Response } from "express";
import { z } from "zod";
import AppError from "../services/error.js";
import { EventIngestionService } from "../services/index.js";
import { invalidateOrder } from "../services/backfill.js";
import { botEventSchema } from "../schemas/index.js";
import { sendSuccess } from "../utils/index.js";

const router = Router();
const ingestionService = new EventIngestionService();
const txHashSchema = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const indexSchema = z.string().regex(/^\d{1,10}$/);

router.post("/events", async (req: Request, res: Response) => {
  const parsed = botEventSchema.safeParse(req.body);
  if (!parsed.success) {
    throw new AppError(400, parsed.error.issues.map((issue) => issue.message).join("; "));
  }

  const result = await ingestionService.ingest(parsed.data);

  return sendSuccess(res, "Event ingested", {
    requestId: res.locals.requestId,
    result,
  });
});

router.post("/orders/:txHash/:index/invalidate", async (req: Request, res: Response) => {
  const txHash = txHashSchema.safeParse(req.params.txHash);
  const index = indexSchema.safeParse(req.params.index);
  if (!txHash.success || !index.success) {
    throw new AppError(400, "Invalid order outpoint");
  }

  const orderId = `${txHash.data}:${index.data}`;
  const invalidated = await invalidateOrder(orderId);

  return sendSuccess(res, "Order invalidated", {
    requestId: res.locals.requestId,
    orderId,
    invalidated,
  });
});

export default router;