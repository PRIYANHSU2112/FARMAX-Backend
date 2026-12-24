-- D-84: GST vouchers of ad wallet top-ups and their refunds (used by the next migration).
ALTER TYPE "AdInvoiceKind" ADD VALUE IF NOT EXISTS 'RECEIPT_VOUCHER';
ALTER TYPE "AdInvoiceKind" ADD VALUE IF NOT EXISTS 'REFUND_VOUCHER';
