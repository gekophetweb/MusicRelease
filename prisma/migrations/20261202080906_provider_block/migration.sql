-- CreateTable
CREATE TABLE "ProviderBlock" (
    "provider" "Provider" NOT NULL,
    "until" TIMESTAMP(3) NOT NULL,
    "reason" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProviderBlock_pkey" PRIMARY KEY ("provider")
);
