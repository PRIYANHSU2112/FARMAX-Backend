// Public API of the shifts feature. Other features import ONLY from here.
export { SHIFTS_AREA } from './shifts.docs.js';
export { driverShiftsModule, shiftsAdminModule, shiftsModule } from './shifts.module.js';
export type { ShiftRow } from './shifts.repository.js';
export { type ShiftsService, shiftView } from './shifts.service.js';
