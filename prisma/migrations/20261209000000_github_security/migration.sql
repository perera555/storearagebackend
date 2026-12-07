-- CreateEnum
CREATE TYPE "GitConnection" AS ENUM ('CONNECTED', 'DISCONNECTED', 'SUSPENDED');

-- AlterTable
ALTER TABLE "GitInstallation" ADD COLUMN     "accountId" TEXT,
ADD COLUMN     "githubLogin" TEXT,
ADD COLUMN     "githubUserId" TEXT,
ADD COLUMN     "suspendedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Project" ADD COLUMN     "gitStatus" "GitConnection" NOT NULL DEFAULT 'CONNECTED',
ADD COLUMN     "gitStatusAt" TIMESTAMP(3),
ADD COLUMN     "gitStatusReason" TEXT;

-- CreateTable
CREATE TABLE "GitHubDelivery" (
    "id" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "action" TEXT,
    "outcome" TEXT NOT NULL,
    "detail" JSONB,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GitHubDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "GitHubDelivery_receivedAt_idx" ON "GitHubDelivery"("receivedAt");

-- CreateIndex
CREATE UNIQUE INDEX "GitInstallation_installationId_key" ON "GitInstallation"("installationId");

