-- DropIndex
DROP INDEX "E2eeHandshake_channelId_epoch_key";

-- AlterTable
ALTER TABLE "E2eeGroup" ADD COLUMN     "generation" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "E2eeHandshake" ADD COLUMN     "generation" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "E2eeWelcome" ADD COLUMN     "generation" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "E2eeJoinRequest" (
    "id" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "E2eeJoinRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "E2eeJoinRequest_channelId_deviceId_generation_key" ON "E2eeJoinRequest"("channelId", "deviceId", "generation");

-- CreateIndex
CREATE UNIQUE INDEX "E2eeHandshake_channelId_generation_epoch_key" ON "E2eeHandshake"("channelId", "generation", "epoch");

-- AddForeignKey
ALTER TABLE "E2eeJoinRequest" ADD CONSTRAINT "E2eeJoinRequest_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "E2eeDevice"("id") ON DELETE CASCADE ON UPDATE CASCADE;
