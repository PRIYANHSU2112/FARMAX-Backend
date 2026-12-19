// Public API of the stock feature. Other features import ONLY from here.
export {
  stockAdminModule,
  stockInternalModule,
  stockMetricsModule,
  stockModule,
} from './stock.module.js';
export type { StockEngine, StockMove, ApplyContext } from './stock.engine.js';
export type { StockService } from './stock.service.js';
export type { VariantRow } from './stock.repository.js';
export type { AdjustmentLine, AdjustmentPlan } from './stock.types.js';
export type { CnInput, CnLineInput, CnResult, StockInbound } from './stock.inbound.js';
export type { CnHeadRow, CnLineRow } from './stock.inbound.repository.js';
export type { StockUnits } from './stock.units.js';
export { StockBins, type BinUse } from './stock.bins.js';
export type { UnitLabelRow } from './stock.units.repository.js';
export type { StockSettings } from './stock.settings.js';
export { type Snapshot, type StockRollups, istDayOf, valueBasis } from './stock.rollups.js';
export { CUTOVER_AREA, LIFECYCLE_AREA, OPS_AREA, STOCK_AREA, VENDORS_AREA } from './stock.docs.js';
export * from './stock.rules.js';
