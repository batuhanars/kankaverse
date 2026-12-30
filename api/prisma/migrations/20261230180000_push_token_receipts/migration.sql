-- 2026-12-30: Expo teslimat makbuzu denetimi ve FCM'in reddettiği anahtarın işaretlenmesi
ALTER TABLE "PushToken" ADD COLUMN "invalidatedAt" TIMESTAMP(3),
ADD COLUMN "receiptTicketAt" TIMESTAMP(3),
ADD COLUMN "receiptTicketId" TEXT;
