import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db";
import { requireAuth } from "../middleware/auth";

const router = Router();
router.use(requireAuth);

// Create a customer together with their first vehicle
router.post("/customers", async (req, res) => {
  const parsed = z.object({
    name: z.string().min(2),
    phone: z.string().min(5),
    telegramChatId: z.string().optional(),
    vehicle: z.object({
      plate: z.string().min(2),
      make: z.string().optional(),
      model: z.string().optional(),
      year: z.number().int().optional(),
      mileage: z.number().int().optional(),
    }).optional(),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const garageId = req.user!.garageId;
  const { vehicle, ...c } = parsed.data;
  try {
    const customer = await prisma.customer.create({
      data: {
        ...c,
        garageId,
        vehicles: vehicle
          ? { create: { ...vehicle, plate: vehicle.plate.toUpperCase().replace(/\s/g, ""), garageId } }
          : undefined,
      },
      include: { vehicles: true },
    });
    res.status(201).json(customer);
  } catch {
    res.status(409).json({ error: "Phone or plate already exists in this garage" });
  }
});

// Instant lookup by plate OR phone, with service history
router.get("/search", async (req, res) => {
  const q = String(req.query.q ?? "").trim();
  if (q.length < 3) return res.status(400).json({ error: "Type at least 3 characters" });
  const garageId = req.user!.garageId;
  const plate = q.toUpperCase().replace(/\s/g, "");

  const vehicles = await prisma.vehicle.findMany({
    where: {
      garageId,
      OR: [
        { plate: { contains: plate } },
        { customer: { phone: { contains: q } } },
      ],
    },
    include: {
      customer: true,
      jobCards: { orderBy: { openedAt: "desc" }, take: 10, include: { tasks: true, parts: { include: { part: true } } } },
    },
    take: 20,
  });
  res.json(vehicles);
});

export default router;
