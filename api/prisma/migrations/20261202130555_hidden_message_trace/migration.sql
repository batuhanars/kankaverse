-- CreateTable
CREATE TABLE "HiddenMessageTrace" (
    "userId" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HiddenMessageTrace_pkey" PRIMARY KEY ("userId","messageId")
);

-- CreateIndex
CREATE INDEX "HiddenMessageTrace_messageId_idx" ON "HiddenMessageTrace"("messageId");

-- AddForeignKey
ALTER TABLE "HiddenMessageTrace" ADD CONSTRAINT "HiddenMessageTrace_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HiddenMessageTrace" ADD CONSTRAINT "HiddenMessageTrace_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "Message"("id") ON DELETE CASCADE ON UPDATE CASCADE;
