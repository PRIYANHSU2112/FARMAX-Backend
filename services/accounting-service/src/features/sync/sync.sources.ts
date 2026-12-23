import { captures, items, payables, refunds, vendors } from './sync.money.js';
import { dispatches, taxDocuments } from './sync.sales.js';
import type { SyncSource } from './sync.types.js';

/** Every source, in reading order: names first, then documents, then what refers to them. */
export const SOURCES = [
  vendors,
  items,
  taxDocuments,
  dispatches,
  payables,
  captures,
  refunds,
] as unknown as readonly SyncSource[];
