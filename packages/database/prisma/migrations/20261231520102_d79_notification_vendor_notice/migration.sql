-- D-79: one generic vendor notice (vendor-service `vendor.notice.v1`); the producer writes the
-- title and body, notification-service sends them to the vendor's users holding the permission.
INSERT INTO "notification_templates" ("id", "key", "channel", "title", "body", "variables", "description") VALUES
  (gen_random_uuid(), 'vendor.notice', 'IN_APP', '{{title}}', '{{body}}',
   '[{"name":"title","type":"string","maxLength":160},{"name":"body","type":"string","required":false,"maxLength":500}]',
   'Vendor portal: notice from vendor-service (invoice check, application, agreement, licence, PO, payout …)'),
  (gen_random_uuid(), 'vendor.notice', 'EMAIL', '{{title}}', '{{body}}',
   '[{"name":"title","type":"string","maxLength":160},{"name":"body","type":"string","required":false,"maxLength":500}]',
   'Vendor portal: notice from vendor-service, by email');
