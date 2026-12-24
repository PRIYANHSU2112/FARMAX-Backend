import { adBookings, adDocuments, adPayments, adPayouts, adRefunds } from './sync.ads.js';
import { settlements } from './sync.gateway.js';
import { captures, items, payables, refunds, vendors } from './sync.money.js';
import { dispatches, taxDocuments } from './sync.sales.js';
import { consultations, driverStatements, labBookings, walletEntries } from './sync.services.js';
import {
  debitNotes,
  stockLosses,
  supplierInvoices,
  transferInvoices,
  valuations,
} from './sync.stock.js';
import type { SyncSource } from './sync.types.js';
import { vendorBills, vendorDeductions, vendorRuns } from './sync.vendor.js';

/** Every source, in reading order: names first, then documents, then what refers to them. */
export const SOURCES = [
  vendors,
  items,
  taxDocuments,
  dispatches,
  payables,
  vendorBills,
  vendorDeductions,
  vendorRuns,
  captures,
  refunds,
  settlements,
  consultations,
  labBookings,
  adDocuments,
  adPayments,
  adRefunds,
  adPayouts,
  adBookings,
  walletEntries,
  driverStatements,
  supplierInvoices,
  debitNotes,
  valuations,
  transferInvoices,
  stockLosses,
] as unknown as readonly SyncSource[];
