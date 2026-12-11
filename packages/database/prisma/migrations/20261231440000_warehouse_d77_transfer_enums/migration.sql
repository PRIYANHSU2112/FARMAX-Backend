-- D-77 W12: transfer picking / ready / completed steps.
ALTER TYPE "WmsTransferStatus" ADD VALUE IF NOT EXISTS 'PICKING';
ALTER TYPE "WmsTransferStatus" ADD VALUE IF NOT EXISTS 'READY';
ALTER TYPE "WmsTransferStatus" ADD VALUE IF NOT EXISTS 'COMPLETED';
