import { Prisma } from "@prisma/client";

type Tx = Prisma.TransactionClient;

export async function defaultWarehouse(tx: Tx, garageId: string) {
  const found = await tx.warehouse.findFirst({ where: { garageId, isDefault: true, active: true } });
  if (found) return found;
  return tx.warehouse.create({ data: { garageId, name: "Main warehouse", isDefault: true } });
}

// The requested warehouse (must be active), or the default one
export async function resolveWarehouse(tx: Tx, garageId: string, warehouseId?: string | null) {
  if (!warehouseId) return defaultWarehouse(tx, garageId);
  const w = await tx.warehouse.findFirst({ where: { id: warehouseId, garageId, active: true } });
  if (!w) throw new Error("WAREHOUSE_NOT_FOUND");
  return w;
}

// Where returned stock goes: its original warehouse if still active, otherwise the default
export async function returnWarehouse(tx: Tx, garageId: string, warehouseId?: string | null) {
  if (warehouseId) {
    const w = await tx.warehouse.findFirst({ where: { id: warehouseId, garageId, active: true } });
    if (w) return w;
  }
  return defaultWarehouse(tx, garageId);
}

// Choose where to issue from: the preferred warehouse, else the default if it can cover the
// quantity, else the active warehouse with the most stock that can cover it.
export async function pickWarehouse(tx: Tx, garageId: string, partId: string, qty: number, preferred?: string | null) {
  if (preferred) return (await resolveWarehouse(tx, garageId, preferred)).id;

  const def = await defaultWarehouse(tx, garageId);
  const level = await tx.stockLevel.findUnique({ where: { partId_warehouseId: { partId, warehouseId: def.id } } });
  if (level && level.quantity >= qty) return def.id;

  const other = await tx.stockLevel.findFirst({
    where: { partId, quantity: { gte: qty }, warehouse: { garageId, active: true } },
    orderBy: { quantity: "desc" },
  });
  if (!other) throw new Error("INSUFFICIENT_STOCK");
  return other.warehouseId;
}

// Take stock out of one warehouse. Cannot go below zero, even with simultaneous requests.
export async function takeStock(tx: Tx, p: { garageId: string; partId: string; warehouseId: string; qty: number }) {
  const upd = await tx.stockLevel.updateMany({
    where: { partId: p.partId, warehouseId: p.warehouseId, quantity: { gte: p.qty }, part: { garageId: p.garageId } },
    data: { quantity: { decrement: p.qty } },
  });
  if (upd.count === 0) throw new Error("INSUFFICIENT_STOCK");
  await tx.part.update({ where: { id: p.partId }, data: { quantity: { decrement: p.qty } } });
}

// Add stock to one warehouse (creates the level if needed). The caller has checked the part belongs to the garage.
export async function putStock(tx: Tx, p: { partId: string; warehouseId: string; qty: number; bin?: string | null }) {
  await tx.stockLevel.upsert({
    where: { partId_warehouseId: { partId: p.partId, warehouseId: p.warehouseId } },
    update: { quantity: { increment: p.qty }, ...(p.bin ? { bin: p.bin } : {}) },
    create: { partId: p.partId, warehouseId: p.warehouseId, quantity: p.qty, bin: p.bin ?? null },
  });
  await tx.part.update({ where: { id: p.partId }, data: { quantity: { increment: p.qty } } });
}

// Move good stock to the damaged count (no longer available)
export async function damageStock(tx: Tx, p: { garageId: string; partId: string; warehouseId: string; qty: number }) {
  const upd = await tx.stockLevel.updateMany({
    where: { partId: p.partId, warehouseId: p.warehouseId, quantity: { gte: p.qty }, part: { garageId: p.garageId } },
    data: { quantity: { decrement: p.qty }, damaged: { increment: p.qty } },
  });
  if (upd.count === 0) throw new Error("INSUFFICIENT_STOCK");
  await tx.part.update({ where: { id: p.partId }, data: { quantity: { decrement: p.qty } } });
}