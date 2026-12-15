-- D-78 C55: warehouse notification categories (SYSTEM already exists).
ALTER TYPE "NotificationCategory" ADD VALUE IF NOT EXISTS 'STOCK';
ALTER TYPE "NotificationCategory" ADD VALUE IF NOT EXISTS 'TRANSFER';
ALTER TYPE "NotificationCategory" ADD VALUE IF NOT EXISTS 'RECEIVING';
ALTER TYPE "NotificationCategory" ADD VALUE IF NOT EXISTS 'DISPATCH';
ALTER TYPE "NotificationCategory" ADD VALUE IF NOT EXISTS 'ADJUSTMENT';
