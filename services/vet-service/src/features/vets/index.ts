// Public API of the vets feature. Other features import ONLY from here.
export { DOCTOR_PROFILE_AREA, VETS_AREA } from './vets.docs.js';
export { vetsDoctorModule, vetsModule } from './vets.module.js';
export { badgeOf, experienceYears, ratingOf, verifiedUntilYear } from './vets.rules.js';
export type { VetBrief, VetRow, VetsService } from './vets.service.js';
export { VET_TRANSITIONS } from './vets.transitions.js';
export type { VetInput } from './vets.types.js';
