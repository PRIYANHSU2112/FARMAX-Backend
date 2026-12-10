// Public API of the floor feature (D-74 W8). Other features import ONLY from here.
export { floorAdminModule, floorModule, floorSetupModule } from './floor.module.js';
export { ADMIN_STRATEGY_TAG, MOVES_AREA, PUTAWAY_AREA, STORAGE_FLOOR_AREA } from './floor.docs.js';
export type { FloorCompat, CheckedBin } from './floor.compat.js';
export type { FloorPutaway } from './floor.putaway.js';
export type { FloorService } from './floor.service.js';
export type { FloorMoves } from './floor.moves.js';
export type { FloorStorage } from './floor.storage.js';
