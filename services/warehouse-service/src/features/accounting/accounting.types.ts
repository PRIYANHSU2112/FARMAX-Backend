export const INVOICE_STATUSES = ['PENDING', 'VERIFIED', 'POSTED', 'REJECTED'] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export interface InvoiceLine {
  variantId: string;
  sku: string | null;
  name: string | null;
  /** GRN accepted units. */
  grnQty: number;
  invoiceQty: number;
  qtyDiff: number;
  /** PO rate excl. GST; null without a PO. */
  poRatePaise: number | null;
  ratePaise: number;
  rateDiffPaise: number | null;
  amountPaise: number;
}

export interface HistoryEntry {
  action: 'CAPTURED' | 'RESUBMITTED' | 'VERIFIED' | 'POSTED' | 'REJECTED';
  by: string;
  at: string;
  note: string | null;
}

export interface StoredDoc {
  mediaKey: string;
  mime: string;
  sizeBytes: number;
  fileName: string | null;
}

export interface CaptureInput {
  invoiceNo: string;
  invoiceDate: string;
  taxPaise: number;
  lines: { variantId: string; qty: number; ratePaise: number }[];
  /** media receipts (purpose wms_document): the invoice copy first. */
  documents: string[];
}

export interface DocumentsQuery {
  warehouseId?: string;
  status?: InvoiceStatus;
  q?: string;
  page: number;
  limit: number;
}

/** D-84 consignment register: how near vendor stock is to the end of its six months. */
export const CONSIGNMENT_STATES = ['OVERDUE', 'RETURN_NOW', 'DUE_SOON', 'OK'] as const;
export type ConsignmentState = (typeof CONSIGNMENT_STATES)[number];
export interface ConsignmentFilter {
  vendorId?: string;
  warehouseId?: string;
  q?: string;
  state?: ConsignmentState;
}
