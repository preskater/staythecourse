-- CreateEnum
CREATE TYPE "BankConnectionStatus" AS ENUM ('PENDING', 'CONNECTED', 'REAUTH_REQUIRED', 'ERROR', 'DISCONNECTED');

-- CreateEnum
CREATE TYPE "BankAuthorizationAction" AS ENUM ('CONNECT', 'REAUTHORIZE');

-- CreateTable
CREATE TABLE "BankConnection" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "externalConnectionId" TEXT,
    "bankName" TEXT NOT NULL,
    "status" "BankConnectionStatus" NOT NULL DEFAULT 'PENDING',
    "authorisationExpiresAt" TIMESTAMPTZ(3),
    "lastSyncedAt" TIMESTAMPTZ(3),
    "lastSyncError" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "BankConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BankIdentity" (
    "connectionId" TEXT NOT NULL,
    "usernameCiphertext" TEXT NOT NULL,
    "passwordCiphertext" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "BankIdentity_pkey" PRIMARY KEY ("connectionId")
);

-- CreateTable
CREATE TABLE "BankAuthorizationState" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "action" "BankAuthorizationAction" NOT NULL,
    "webFormId" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "usedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BankAuthorizationState_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BankConnection_workspaceId_idx" ON "BankConnection"("workspaceId");

-- CreateIndex
CREATE INDEX "BankConnection_workspaceId_status_idx" ON "BankConnection"("workspaceId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "BankConnection_workspaceId_externalConnectionId_key" ON "BankConnection"("workspaceId", "externalConnectionId");

-- CreateIndex
CREATE INDEX "BankAuthorizationState_workspaceId_webFormId_idx" ON "BankAuthorizationState"("workspaceId", "webFormId");

-- CreateIndex
CREATE INDEX "BankAuthorizationState_expiresAt_idx" ON "BankAuthorizationState"("expiresAt");

-- AddForeignKey
ALTER TABLE "BankConnection" ADD CONSTRAINT "BankConnection_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BankIdentity" ADD CONSTRAINT "BankIdentity_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "BankConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BankAuthorizationState" ADD CONSTRAINT "BankAuthorizationState_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BankAuthorizationState" ADD CONSTRAINT "BankAuthorizationState_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "BankConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
