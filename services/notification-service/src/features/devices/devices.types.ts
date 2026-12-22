import type { NotificationApp } from '../../domain.js';

export const PLATFORMS = ['ANDROID', 'IOS', 'WEB'] as const;
export type DevicePlatform = (typeof PLATFORMS)[number];

/** D-81: FCM for every app; APNS_VOIP = iOS PushKit token, used only for call rings. */
export const TOKEN_KINDS = ['FCM', 'APNS_VOIP'] as const;
export type TokenKind = (typeof TOKEN_KINDS)[number];

/** Active tokens per user; registering an 11th revokes the least recently seen. */
export const MAX_DEVICES_PER_USER = 10;

export interface RegisterDeviceInput {
  token: string;
  platform: DevicePlatform;
  kind?: TokenKind;
  app?: NotificationApp;
  deviceId?: string;
}

/** Never includes the token itself. */
export interface DeviceView {
  id: string;
  app: NotificationApp;
  platform: DevicePlatform;
  kind: TokenKind;
  deviceId: string | null;
  lastSeenAt: Date;
  createdAt: Date;
}
