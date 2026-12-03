// Public API of the settings feature. Other features import ONLY from here.
export { SETTINGS_AREA } from './settings.docs.js';
export { settingsModule } from './settings.module.js';
export {
  type Contact,
  DOC_TYPES,
  DRIVER_DOC_TYPES,
  type DocType,
  type DriverType,
  type TdsRule,
  type FailureReason,
  type SettingValues,
  VEHICLE_DOC_TYPES,
} from './settings.rules.js';
export type { SettingsService } from './settings.service.js';
