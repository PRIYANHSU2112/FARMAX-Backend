// Public API of the labels feature (D-74 W7). Other features import ONLY from here.
export { labelsAdminModule, labelsModule } from './labels.module.js';
export { LABELS_AREA } from './labels.docs.js';
export type { ConsignmentInput, LabelsService } from './labels.service.js';
export type { LabelsPrint } from './labels.print.js';
export { RELABEL_REASONS } from './labels.rules.js';
