// Public API of the storage feature. Other features import ONLY from here.
export { storageModule } from './storage.module.js';
export type { BinLocation, StorageService } from './storage.service.js';
export { ADMIN_STORAGE_TAG } from './storage.docs.js';
export { RESOURCE_STATUSES } from './storage.validation.js';
export * from './storage.compat.js';
export { BIN_TYPES } from './storage.validation.js';
