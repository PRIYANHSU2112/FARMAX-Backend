-- D-84 step 4: units whose cost is already in the books as a loss (value ₹0, disposal only).
-- Alone in its file: a new enum value cannot be used in the transaction that adds it.
ALTER TYPE "WmsOwnerType" ADD VALUE IF NOT EXISTS 'LOSS_BOOKED';
