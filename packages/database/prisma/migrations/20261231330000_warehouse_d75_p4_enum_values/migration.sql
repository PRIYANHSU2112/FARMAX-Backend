-- D-75 P4: enum values in their own migration (used only after this commits).
ALTER TYPE "WmsAlertType" ADD VALUE 'REDELIVERY';
ALTER TYPE "WmsCarrierType" ADD VALUE 'COURIER';
ALTER TYPE "WmsGatePurpose" ADD VALUE 'DISPATCH_TRIP';
