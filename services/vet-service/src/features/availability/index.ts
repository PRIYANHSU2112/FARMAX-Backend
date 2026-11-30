// Public API of the availability feature. Other features import ONLY from here.
export { AVAILABILITY_AREA } from './availability.docs.js';
export { availabilityDoctorModule, availabilityModule } from './availability.module.js';
export {
  type Rule,
  type Slot,
  type SlotContext,
  daySlots,
  istDateOf,
  istToUtc,
  ruleCovers,
  nextSlot,
  slotDays,
} from './availability.rules.js';
export type { AvailabilityService } from './availability.service.js';
