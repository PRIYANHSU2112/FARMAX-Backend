-- D-77 W14.10: return to vendor dispatched (stock leaves the warehouse).
ALTER TYPE "WmsMovementType" ADD VALUE IF NOT EXISTS 'VENDOR_RETURN';
