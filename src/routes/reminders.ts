import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db";
import { requireAuth } from "../middleware/auth";
import { deliverReminder, telegramEnabled } from "../services/telegram";

const router = Router();
router.use(requireAuth);

const STATUSES = ["PENDING", "SENT", "FAILED", "CANCELLED"] as const;

router.get("/telegram/status", (_req, res) => res.json({ enabled: telegramEnabled() }));

router.get("/reminders", async (req, res) => {
  const s = String(req.query.status ?? "PENDING");
  const status = (STATUSES as readonly string[]).includes(s) ? (s as (typeof STATUSES)[number]) : "PENDING";
  const list = await prisma.reminder.findMany({
    where: { garageId: req.user!.garageId, status },
    include: { vehicle: { include: { customer: true } } },
    orderBy: { dueDate: "asc" },
    take: 200,
  });
  res.json(list);
});

router.post("/reminders", async (req, res) => {
  const parsed = z.object({
    vehicleId: z.string(),
    reason: z.string().min(2),
    dueDate: z.string().min(8),
    channel: z.enum(["TELEGRAM", "SMS"]).default("TELEGRAM"),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const due = new Date(parsed.data.dueDate);
  if (Number.isNaN(due.getTime())) return res.status(400).json({ error: "Invalid date" });

  const garageId = req.user!.garageId;
  const v = await prisma.vehicle.findFirst({ where: { id: parsed.data.vehicleId, garageId } });
  if (!v) return res.status(404).json({ error: "Vehicle not found" });

  const r = await prisma.reminder.create({
    data: { garageId, vehicleId: v.id, reason: parsed.data.reason, dueDate: due, channel: parsed.data.channel },
  });
  res.status(201).json(r);
});

router.post("/reminders/:id/send", async (req, res) => {
  const r = await prisma.reminder.findFirst({ where: { id: req.params.id as string, garageId: req.user!.garageId } });
  if (!r) return res.status(404).json({ error: "Reminder not found" });
  if (r.status !== "PENDING" && r.status !== "FAILED") return res.status(409).json({ error: "Reminder is already closed" });

  const result = await deliverReminder(r.id);
  if (result === "sent") return res.json({ ok: true });
  const messages = {
    disabled: "Telegram is not set up on the server yet. Call the customer, then use Mark done.",
    no_chat: "This customer has not linked Telegram. Call them, then use Mark done.",
    failed: "Telegram could not deliver the message. Try again later.",
  } as const;
  res.status(409).json({ error: messages[result] });
});

router.post("/reminders/:id/done", async (req, res) => {
  const r = await prisma.reminder.updateMany({
    where: { id: req.params.id as string, garageId: req.user!.garageId, status: { in: ["PENDING", "FAILED"] } },
    data: { status: "SENT", sentAt: new Date() },
  });
  if (r.count === 0) return res.status(404).json({ error: "Reminder not found or already closed" });
  res.json({ ok: true });
});

router.post("/reminders/:id/cancel", async (req, res) => {
  const r = await prisma.reminder.updateMany({
    where: { id: req.params.id as string, garageId: req.user!.garageId, status: { in: ["PENDING", "FAILED"] } },
    data: { status: "CANCELLED" },
  });
  if (r.count === 0) return res.status(404).json({ error: "Reminder not found or already closed" });
  res.json({ ok: true });
});

export default router;