-- CreateTable
CREATE TABLE "BankAccountLink" (
    "id" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "externalAccountId" TEXT NOT NULL,
    "maskedIban" TEXT NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "BankAccountLink_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BankAccountLink_connectionId_idx" ON "BankAccountLink"("connectionId");

-- CreateIndex
CREATE UNIQUE INDEX "BankAccountLink_connectionId_externalAccountId_key" ON "BankAccountLink"("connectionId", "externalAccountId");

-- CreateIndex
CREATE UNIQUE INDEX "BankAccountLink_accountId_key" ON "BankAccountLink"("accountId");

-- AddForeignKey
ALTER TABLE "BankAccountLink" ADD CONSTRAINT "BankAccountLink_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "BankConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BankAccountLink" ADD CONSTRAINT "BankAccountLink_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE;
