import "dotenv/config";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  const garages = await prisma.garage.findMany();
  for (const g of garages) {
    let w = await prisma.warehouse.findFirst({ where: { garageId: g.id, isDefault: true } });
    if (!w) w = await prisma.warehouse.create({ data: { garageId: g.id, name: "Main warehouse", isDefault: true } });

    const parts = await prisma.part.findMany({ where: { garageId: g.id } });
    for (const p of parts) {
      await prisma.stockLevel.upsert({
        where: { partId_warehouseId: { partId: p.id, warehouseId: w.id } },
        update: {},
        create: { partId: p.id, warehouseId: w.id, quantity: p.quantity },
      });
    }
    await prisma.jobPart.updateMany({ where: { status: "ISSUED", warehouseId: null, jobCard: { garageId: g.id } }, data: { warehouseId: w.id } });
    await prisma.stockMovement.updateMany({ where: { warehouseId: null, part: { garageId: g.id } }, data: { warehouseId: w.id } });

    const sum = await prisma.stockLevel.aggregate({ where: { warehouse: { garageId: g.id } }, _sum: { quantity: true } });
    const total = parts.reduce((s, p) => s + p.quantity, 0);
    console.log(`${g.name}: ${parts.length} parts, stock ${total} -> warehouse total ${sum._sum.quantity ?? 0}${total === (sum._sum.quantity ?? 0) ? " OK" : " MISMATCH"}`);
  }
}

main().finally(() => prisma.$disconnect());