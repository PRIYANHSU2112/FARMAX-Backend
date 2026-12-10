-- D-75 W11.13: dispatch SMS with the customer tracking link + re-delivery slot message.
-- {{trackingUrl}} is rendered as the mask '…/track/••••' (stored text); notification-service swaps
-- in the live link only in memory at SMS send time (the token is a bearer secret).
UPDATE "notification_templates"
SET "variables" = '[{"name":"orderNo","type":"string","maxLength":40},{"name":"shipmentNo","type":"string","maxLength":20},{"name":"trackingUrl","type":"string","maxLength":200,"required":false}]'
WHERE "key" = 'shipment.dispatched' AND "channel" = 'IN_APP' AND "locale" = 'en';

INSERT INTO "notification_templates" ("id", "key", "channel", "title", "body", "variables", "description") VALUES
  (gen_random_uuid(), 'shipment.dispatched', 'SMS', NULL,
   'FarmX: order {{orderNo}} has left our warehouse. Track it: {{trackingUrl}}',
   '[{"name":"orderNo","type":"string","maxLength":40},{"name":"shipmentNo","type":"string","maxLength":20},{"name":"trackingUrl","type":"string","maxLength":200,"required":false}]',
   'Buyer SMS: dispatched + tracking link (filled in at send time, stored masked)'),
  (gen_random_uuid(), 'shipment.slot_confirmed', 'IN_APP', 'New delivery time for order {{orderNo}}',
   'We will deliver shipment {{shipmentNo}} of order {{orderNo}} on {{slotLabel}}. Track it in the app.',
   '[{"name":"orderNo","type":"string","maxLength":40},{"name":"shipmentNo","type":"string","maxLength":20},{"name":"slotLabel","type":"string","maxLength":40},{"name":"trackingUrl","type":"string","maxLength":200,"required":false}]',
   'Buyer: re-delivery slot confirmed after a failed delivery'),
  (gen_random_uuid(), 'shipment.slot_confirmed', 'SMS', NULL,
   'FarmX: order {{orderNo}} will be delivered on {{slotLabel}}. Track it: {{trackingUrl}}',
   '[{"name":"orderNo","type":"string","maxLength":40},{"name":"shipmentNo","type":"string","maxLength":20},{"name":"slotLabel","type":"string","maxLength":40},{"name":"trackingUrl","type":"string","maxLength":200,"required":false}]',
   'Buyer SMS: re-delivery slot + tracking link (filled in at send time, stored masked)')
ON CONFLICT ("key", "channel", "locale", "version") DO NOTHING;
