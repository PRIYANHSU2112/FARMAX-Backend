-- D-81 P4: missed in-app call (vet app, web doctor panel and farmer app; PUSH falls back to IN_APP).
INSERT INTO "notification_templates" ("id", "key", "channel", "title", "body", "variables", "description") VALUES
  (gen_random_uuid(), 'vet.call_missed', 'IN_APP', 'Missed {{mode}} call',
   'You missed a {{mode}} call about your consultation. Open the app to call back or reply in chat.',
   '[{"name":"mode","type":"string","maxLength":5}]',
   'The person called: an in-app call nobody answered')
ON CONFLICT DO NOTHING;
