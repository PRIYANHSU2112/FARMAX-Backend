-- D-81: the FarmX Vet app gets its own inbox / push app, and device tokens get a kind (FCM, or an
-- iOS PushKit VoIP token used only for call rings).
ALTER TYPE "NotificationApp" ADD VALUE 'VET';

CREATE TYPE "NotificationTokenKind" AS ENUM ('FCM', 'APNS_VOIP');

ALTER TABLE "notification_device_tokens"
  ADD COLUMN "kind" "NotificationTokenKind" NOT NULL DEFAULT 'FCM';
