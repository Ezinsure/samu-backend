-- AlterEnum: add Irembo partner portal role
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'IREMBO_PARTNER';
