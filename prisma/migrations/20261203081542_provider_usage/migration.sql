-- CreateTable
CREATE TABLE "ProviderUsage" (
    "provider" "Provider" NOT NULL,
    "day" DATE NOT NULL,
    "requests" INTEGER NOT NULL DEFAULT 0,
    "rateLimited" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "ProviderUsage_pkey" PRIMARY KEY ("provider","day")
);
