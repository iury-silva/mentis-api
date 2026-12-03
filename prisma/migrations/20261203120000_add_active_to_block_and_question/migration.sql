-- AlterTable
ALTER TABLE "public"."block" ADD COLUMN     "active" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "public"."question" ADD COLUMN     "active" BOOLEAN NOT NULL DEFAULT true;
