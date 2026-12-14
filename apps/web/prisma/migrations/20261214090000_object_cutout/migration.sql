-- silver / Judaica photos cut by a background-removal model: its job type and the measurement of every run
ALTER TYPE "JobType" ADD VALUE IF NOT EXISTS 'CUTOUT';

CREATE TABLE "CutoutRun" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "assetId" UUID NOT NULL,
    "engine" TEXT NOT NULL,
    "ok" BOOLEAN NOT NULL,
    "ms" INTEGER NOT NULL,
    "cpuMs" INTEGER NOT NULL,
    "peakMb" INTEGER NOT NULL,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CutoutRun_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "CutoutRun_organizationId_createdAt_idx" ON "CutoutRun"("organizationId", "createdAt");
