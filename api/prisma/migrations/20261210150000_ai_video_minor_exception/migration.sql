-- 2026-12-10: 18 yasina en fazla 6 ay kalmis minore bilerek taninan yapay zeka video istisnasi
ALTER TABLE "AiVideoGrant" ADD COLUMN "minorException" BOOLEAN NOT NULL DEFAULT false;
