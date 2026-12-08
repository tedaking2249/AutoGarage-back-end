/*
  Warnings:

  - The values [RECEIVED,DIAGNOSED,APPROVED] on the enum `JobStatus` will be removed. If these variants are still used in the database, this will fail.

*/
-- CreateEnum
CREATE TYPE "CustomerType" AS ENUM ('INDIVIDUAL', 'CORPORATE');

-- CreateEnum
CREATE TYPE "PartLineStatus" AS ENUM ('REQUESTED', 'ISSUED');

-- AlterEnum
ALTER TYPE "DealerStatus" ADD VALUE 'RESERVED';

-- AlterEnum
BEGIN;
CREATE TYPE "JobStatus_new" AS ENUM ('PENDING', 'IN_PROGRESS', 'WAITING_PARTS', 'QUALITY_CHECK', 'READY', 'DELIVERED', 'CANCELLED');
ALTER TABLE "public"."JobCard" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "JobCard" ALTER COLUMN "status" TYPE "JobStatus_new" USING ("status"::text::"JobStatus_new");
ALTER TYPE "JobStatus" RENAME TO "JobStatus_old";
ALTER TYPE "JobStatus_new" RENAME TO "JobStatus";
DROP TYPE "public"."JobStatus_old";
ALTER TABLE "JobCard" ALTER COLUMN "status" SET DEFAULT 'PENDING';
COMMIT;

-- AlterEnum
ALTER TYPE "Role" ADD VALUE 'STOREKEEPER';

-- AlterTable
ALTER TABLE "Customer" ADD COLUMN     "address" TEXT,
ADD COLUMN     "customerType" "CustomerType" NOT NULL DEFAULT 'INDIVIDUAL',
ADD COLUMN     "email" TEXT,
ADD COLUMN     "phone2" TEXT;

-- AlterTable
ALTER TABLE "DealerVehicle" ADD COLUMN     "brokerFees" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "mileage" INTEGER;

-- AlterTable
ALTER TABLE "Garage" ADD COLUMN     "address" TEXT,
ADD COLUMN     "tinNumber" TEXT,
ADD COLUMN     "vatRate" DECIMAL(5,2) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN     "discount" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "subtotal" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "taxAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "taxRate" DECIMAL(5,2) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "JobCard" ADD COLUMN     "dealerVehicleId" TEXT,
ADD COLUMN     "estimatedReady" TIMESTAMP(3),
ADD COLUMN     "notes" TEXT,
ALTER COLUMN "status" SET DEFAULT 'PENDING';

-- AlterTable
ALTER TABLE "JobPart" ADD COLUMN     "issuedBy" TEXT,
ADD COLUMN     "requestedBy" TEXT,
ADD COLUMN     "status" "PartLineStatus" NOT NULL DEFAULT 'ISSUED';

-- AlterTable
ALTER TABLE "Part" ADD COLUMN     "binLocation" TEXT,
ADD COLUMN     "category" TEXT,
ADD COLUMN     "compatibleWith" TEXT;

-- AlterTable
ALTER TABLE "Reminder" ADD COLUMN     "nextMileage" INTEGER;

-- AlterTable
ALTER TABLE "StockMovement" ADD COLUMN     "userId" TEXT;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "telegramChatId" TEXT;

-- AlterTable
ALTER TABLE "Vehicle" ADD COLUMN     "color" TEXT,
ADD COLUMN     "fuelType" TEXT;

-- CreateIndex
CREATE INDEX "JobCard_garageId_status_idx" ON "JobCard"("garageId", "status");

-- CreateIndex
CREATE INDEX "Vehicle_vin_idx" ON "Vehicle"("vin");

-- AddForeignKey
ALTER TABLE "JobCard" ADD CONSTRAINT "JobCard_dealerVehicleId_fkey" FOREIGN KEY ("dealerVehicleId") REFERENCES "DealerVehicle"("id") ON DELETE SET NULL ON UPDATE CASCADE;
