// Public API of the indexing feature. Other features import ONLY from here.
export { ADMIN_TAG } from './indexing.docs.js';
export {
  HYBRID_PIPELINE,
  INDEXES,
  INDEX_NAMES,
  type IndexDef,
  type IndexName,
  VECTOR_DEPTH,
  aliasOf,
} from './indexing.indexes.js';
export { indexingModule } from './indexing.module.js';
export type { IndexStore } from './indexing.store.js';
