-- D-76 #45: weather hold reason (its own migration: ADD VALUE cannot share a transaction).
ALTER TYPE "WmsHoldReason" ADD VALUE IF NOT EXISTS 'WEATHER' BEFORE 'OTHER';
