-- D-81: templates for the vet application and registration events (PUSH falls back to IN_APP).
INSERT INTO "notification_templates" ("id", "key", "channel", "title", "body", "variables", "description") VALUES
  (gen_random_uuid(), 'vet.application_submitted', 'IN_APP', 'New vet application',
   'A vet application was submitted. Open Vet applications to review it.',
   '[]', 'Vet desk: application submitted or resubmitted'),
  (gen_random_uuid(), 'vet.application_approved', 'IN_APP', 'Application approved',
   'Your vet application is approved. Open the app to start consulting.',
   '[]', 'Applicant: application approved'),
  (gen_random_uuid(), 'vet.application_rejected', 'IN_APP', 'Application not approved',
   'Your vet application was not approved. Open the app to see the reason.',
   '[]', 'Applicant: application rejected'),
  (gen_random_uuid(), 'vet.application_needs_changes', 'IN_APP', 'Changes needed',
   'Your vet application needs a few changes. Open the app to see what to fix.',
   '[]', 'Applicant: changes requested'),
  (gen_random_uuid(), 'vet.registration_expiring', 'IN_APP', 'Registration ends in {{daysLeft}} days',
   'Your council registration ends on {{validTill}}. Upload the renewal to keep consulting.',
   '[{"name":"daysLeft","type":"number"},{"name":"validTill","type":"string","maxLength":10}]',
   'Vet: council registration expiring (30, 7, 1 days)')
ON CONFLICT DO NOTHING;
