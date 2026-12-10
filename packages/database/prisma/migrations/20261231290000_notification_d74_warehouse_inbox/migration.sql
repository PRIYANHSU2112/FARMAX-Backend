-- D-74 §3: warehouse inbox — kind / tags / action label / must-acknowledge on notifications; kind,
-- priority, warehouse and acknowledgement copied onto the inbox rows; templates for warehouse events.
CREATE TYPE "NotificationKind" AS ENUM ('INFO', 'ALERT', 'ANNOUNCEMENT');

ALTER TABLE "notifications"
  ADD COLUMN "kind" "NotificationKind" NOT NULL DEFAULT 'INFO',
  ADD COLUMN "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "actionLabel" VARCHAR(40),
  ADD COLUMN "requiresAck" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "notification_recipients"
  ADD COLUMN "kind" "NotificationKind" NOT NULL DEFAULT 'INFO',
  ADD COLUMN "priority" "NotificationPriority" NOT NULL DEFAULT 'NORMAL',
  ADD COLUMN "warehouseId" UUID,
  ADD COLUMN "acknowledgedAt" TIMESTAMP(3);

-- Existing inbox rows: copy the notification priority (critical-first sort).
UPDATE "notification_recipients" r SET "priority" = n."priority"
  FROM "notifications" n WHERE n."id" = r."notificationId" AND n."priority" <> 'NORMAL';

INSERT INTO "notification_templates" ("id", "key", "channel", "title", "body", "variables", "description") VALUES
  (gen_random_uuid(), 'warehouse.alert_raised', 'IN_APP', '{{title}}', '{{detail}}',
   '[{"name":"title","type":"string","maxLength":160},{"name":"detail","type":"string","maxLength":500}]',
   'Warehouse staff: HIGH / CRITICAL dashboard alert'),
  (gen_random_uuid(), 'warehouse.user_notice', 'IN_APP', '{{title}}', '{{body}}',
   '[{"name":"title","type":"string","maxLength":160},{"name":"body","type":"string","maxLength":500}]',
   'Warehouse staff: personal notice (override decided, count / task assigned)'),
  (gen_random_uuid(), 'warehouse.bins_frozen', 'IN_APP', 'Bins frozen for count {{countNo}}',
   'No picks or moves from {{bins}} until the count is done.',
   '[{"name":"countNo","type":"string","maxLength":20},{"name":"bins","type":"string","maxLength":400}]',
   'Warehouse staff: bins frozen by a cycle count');
