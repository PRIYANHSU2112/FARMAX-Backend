import type { DocsOptions, ServiceModule } from '@farmx/common/server';

import type { VetConfig } from '../config/index.js';
import { adminTag, doctorTag, farmerTag } from '../docs/shared.js';
import { accountingInternalModule } from '../features/accounting/index.js';
import {
  APPLICATIONS_AREA,
  ONBOARDING_AREA,
  applicationsAdminModule,
  applicationsModule,
} from '../features/applications/index.js';
import { auditModule } from '../features/audit/index.js';
import { CHAT_AREA, chatDoctorModule, chatModule } from '../features/chat/index.js';
import { VETAPP_AREA, vetappModule } from '../features/vetapp/index.js';
import {
  CLINICAL_AREA,
  clinicalDoctorModule,
  clinicalModule,
  clinicalAdminModule,
} from '../features/clinical/index.js';
import { CALLS_AREA, callsDoctorModule, callsModule } from '../features/calls/index.js';
import { RTC_AREA, rtcAdminModule, rtcDoctorModule, rtcModule } from '../features/rtc/index.js';
import {
  CONSULTATIONS_AREA,
  consultationsAdminModule,
  consultationsDoctorModule,
  consultationsModule,
} from '../features/consultations/index.js';
import {
  AVAILABILITY_AREA,
  availabilityDoctorModule,
  availabilityModule,
} from '../features/availability/index.js';
import { DIRECTORY_AREA, directoryModule } from '../features/directory/index.js';
import {
  DISPENSING_AREA,
  dispensingAdminModule,
  dispensingInternalModule,
  dispensingModule,
} from '../features/dispensing/index.js';
import { FLOCKS_AREA, flocksModule } from '../features/flocks/index.js';
import { idempotencyModule } from '../features/idempotency/index.js';
import {
  LABS_AREA,
  labsAdminModule,
  labsDoctorModule,
  labsModule,
} from '../features/labs/index.js';
import { NUDGES_AREA, nudgesModule } from '../features/nudges/index.js';
import { OPTIONS_AREA, optionsModule } from '../features/options/index.js';
import {
  PRESCRIPTIONS_AREA,
  prescriptionsAdminModule,
  prescriptionsDoctorModule,
  prescriptionsInternalModule,
  prescriptionsModule,
} from '../features/prescriptions/index.js';
import { realtimeModule } from '../features/realtime/index.js';
import { REPEATS_AREA, repeatsModule, repeatsAdminModule } from '../features/repeats/index.js';
import {
  REPORTS_AREA,
  reportsAdminModule,
  reportsDoctorModule,
} from '../features/reports/index.js';
import {
  REVIEWS_AREA,
  reviewsAdminModule,
  reviewsDoctorModule,
  reviewsModule,
} from '../features/reviews/index.js';
import { SETTINGS_AREA, settingsModule } from '../features/settings/index.js';
import {
  DOCTOR_PROFILE_AREA,
  VETS_AREA,
  vetsDoctorModule,
  vetsModule,
} from '../features/vets/index.js';
import {
  WITHDRAWALS_AREA,
  withdrawalsDoctorModule,
  withdrawalsModule,
  withdrawalsAdminModule,
} from '../features/withdrawals/index.js';

/**
 * vet-service (D-63): vet consults, chat, prescriptions and lab tests. The gateway maps
 *   /v1/vet/*          → /vet/*           farmer app (own farms only) + /vet/doctor (vets)
 *   /v1/admin/vet/*    → /admin/vet/*     admin panel (warehouse-scoped or GLOBAL grants)
 */
export const features: readonly ServiceModule[] = [
  auditModule,
  idempotencyModule,
  settingsModule,
  optionsModule,
  vetsModule,
  vetsDoctorModule,
  availabilityModule,
  availabilityDoctorModule,
  applicationsModule,
  applicationsAdminModule,
  directoryModule,
  flocksModule,
  consultationsModule,
  consultationsDoctorModule,
  consultationsAdminModule,
  callsModule,
  callsDoctorModule,
  rtcModule,
  rtcDoctorModule,
  rtcAdminModule,
  realtimeModule,
  chatModule,
  chatDoctorModule,
  clinicalModule,
  clinicalDoctorModule,
  clinicalAdminModule,
  prescriptionsModule,
  prescriptionsDoctorModule,
  prescriptionsAdminModule,
  prescriptionsInternalModule,
  dispensingModule,
  dispensingInternalModule,
  dispensingAdminModule,
  repeatsModule,
  repeatsAdminModule,
  withdrawalsModule,
  withdrawalsDoctorModule,
  withdrawalsAdminModule,
  nudgesModule,
  labsModule,
  labsDoctorModule,
  labsAdminModule,
  reviewsModule,
  reviewsDoctorModule,
  reviewsAdminModule,
  reportsAdminModule,
  reportsDoctorModule,
  vetappModule,
  accountingInternalModule,
];

/** Spec only (`/api-docs.json`); the gateway merges it into the single FarmX Swagger UI. */
export const createDocsOptions = (config: VetConfig): DocsOptions => ({
  title: 'FarmX Vet Service API',
  version: config.SERVICE_VERSION,
  description:
    'Vet consults, chat, prescriptions and lab tests (D-63). Phase 1: sheds → flocks → bird-count ledger. Phase 2: vet profiles, documents, availability, freelance applications, the farmer vet directory (home, list, details, slots, favourites) and the doctor profile / presence. Phase 3: booking (holds with "Any vet", prepare, confirm → payment, instant queue, cancel / reschedule / mode switch, order context), the doctor queue and sessions, admin reassign / cancel, masked voice calls. Phase 4: chat (PostgreSQL history + afterSeq sync, receipts, typing, system cards, offline push) over the shared WebSocket layer with a transactional outbox → Redis Stream fan-out. Phase 5: clinical notes + summary + PDF, follow-ups, doctor workspace / patients, prescriptions (templates, quote, warnings, signed issue, PDF + QR verify, supersede, cancel, outcome / medical record), outside prescriptions. Phase 6: prescription cart (pack rounding, substitution, order-service Rx link + reservation saga), auto-repeat cycles (direct orders), withdrawal tracker + safe-dates share, reminder pop-up. Phase 7: lab tests (catalog, pickup slots with capacity, farmer bookings and vet requests with consent, payment, tracking, maker-checker results, PDF report). Phase 8: consultation reviews (rating totals, moderation) and admin reports (vet performance, fee statement, antimicrobial use).',
  tags: [
    { name: 'Health', description: 'Public liveness and readiness probes.' },
    {
      name: farmerTag(DIRECTORY_AREA),
      description:
        'Farmer app: FarmX Vet home (C-21a), vet list with chips (C-21b), Vet Details, date / time slots, favourites.',
    },
    {
      name: farmerTag(FLOCKS_AREA),
      description:
        'Farmer app: sheds, flocks ("About which flock?", C-21b), the bird-count ledger and eggs per day; the trend chart of C-21c.',
    },
    {
      name: farmerTag(APPLICATIONS_AREA),
      description:
        'My applications sent from the farmer app (D-63). Applying moved to the FarmX Vet app (D-81): POST answers 410.',
    },
    {
      name: farmerTag(CONSULTATIONS_AREA),
      description:
        'Farmer app: Book a consult (C-21b hold, C-21c prepare + confirm / pay), Consult now (instant queue), Ask a vet about this order (C-21d), my consultations, cancel / reschedule / VOICE ⇄ CHAT.',
    },
    {
      name: farmerTag(CALLS_AREA),
      description:
        'Farmer app: "Call me" masked voice call during a live VOICE consult; the telephony vendor webhook.',
    },
    {
      name: farmerTag(RTC_AREA),
      description:
        'Farmer app (D-81 P4): in-app VOICE / VIDEO calls with the consult vet on Agora (ring, answer, decline, renew, hang up, quality report) and the Agora webhook. Socket events and push payloads: docs/vet-realtime-contract.md.',
    },
    {
      name: farmerTag(CHAT_AREA),
      description:
        'Farmer app: WhatsApp-like chat with consulted vets — my doctors, history (afterSeq / beforeSeq), send (idempotent), receipts, offline sync, the chat WebSocket (connect token).',
    },
    {
      name: farmerTag(PRESCRIPTIONS_AREA),
      description:
        'Farmer app: prescriptions list (All / Active / Partly dispensed / Antimicrobial), RX detail, document, PDF + QR, share, medical record, Ask for Review, outside prescriptions; public verify.',
    },
    {
      name: farmerTag(CLINICAL_AREA),
      description: 'Farmer app: consultation summary (C-22c) + PDF.',
    },
    {
      name: doctorTag(PRESCRIPTIONS_AREA),
      description:
        'FarmX Vet app / doctor panel: templates, quote, drafts, issue (sign), supersede, cancel, outcome, outside-prescription review.',
    },
    {
      name: doctorTag(CLINICAL_AREA),
      description:
        'FarmX Vet app / doctor panel: notes (finalize, addenda), follow-ups, consultation workspace, patients.',
    },
    {
      name: adminTag(RTC_AREA),
      description:
        'Live consults (D-81 P4): in-app calls ringing or connected now, and call stats.',
    },
    {
      name: adminTag(CLINICAL_AREA),
      description: 'Admin: field visits and follow-ups (scoped).',
    },
    {
      name: adminTag(REPEATS_AREA),
      description: 'Admin: auto-repeat plans (scoped).',
    },
    {
      name: adminTag(WITHDRAWALS_AREA),
      description: 'Admin: safe-to-sell dates of every farm.',
    },
    {
      name: adminTag(PRESCRIPTIONS_AREA),
      description:
        'Admin: prescriptions (scoped), CSV export, cancel, overridden warnings, templates, outside-prescription assignment.',
    },
    {
      name: doctorTag(VETAPP_AREA),
      description:
        "FarmX Vet app (D-81): one read per screen in the app's own shapes (home, badges, config, analytics, queue, consults, workspace, patients, chats, prescriptions, labs, outside Rx), medicines and quick replies. Each route says which screen and repository method uses it.",
    },
    {
      name: doctorTag(CHAT_AREA),
      description:
        'FarmX Vet app / doctor panel: chats with patients (same API, own conversations only).',
    },
    {
      name: doctorTag(CONSULTATIONS_AREA),
      description:
        'FarmX Vet app / doctor panel: instant queue (accept), my consultations, start / complete / farmer no-show.',
    },
    {
      name: doctorTag(ONBOARDING_AREA),
      description:
        'FarmX Vet app (D-81), before a vet profile is linked: the Apply wizard (draft saved step by step with If-Match, documents as media receipts, declarations, submit / withdraw), my application status, and invites to an existing profile.',
    },
    {
      name: doctorTag(CALLS_AREA),
      description: 'FarmX Vet app / doctor panel: call the farmer (masked number).',
    },
    {
      name: doctorTag(RTC_AREA),
      description:
        'FarmX Vet app (D-81 P4): in-app VOICE / VIDEO calls with the farmer on Agora (ring, answer, decline, renew, hang up, quality report). Attempts are counted per mode; `GET /app/consults/{id}/workspace` → `attemptsLeft {VOICE, VIDEO}`.',
    },
    {
      name: doctorTag(DOCTOR_PROFILE_AREA),
      description:
        'FarmX Vet app / doctor panel: my profile (presentation fields) and online / offline presence.',
    },
    {
      name: doctorTag(AVAILABILITY_AREA),
      description: 'FarmX Vet app / doctor panel: my weekly rules and time off.',
    },
    {
      name: adminTag(VETS_AREA),
      description:
        'Admin: vet profiles (warehouse vets / freelance vets), registration verification (maker ≠ checker), status, documents.',
    },
    {
      name: adminTag(AVAILABILITY_AREA),
      description: 'Admin: vet weekly rules, time off, clinic holidays.',
    },
    {
      name: adminTag(APPLICATIONS_AREA),
      description:
        'Admin: vet applications from the FarmX Vet app and the farmer app: claim, ask for changes, approve (creates the vet profile, maker ≠ checker), reject.',
    },
    {
      name: adminTag('Vet invites'),
      description:
        'Admin: link a vet profile to the FarmX Vet app account of a phone (new number, profile made by staff, farmer-app applicant): invite, resend, revoke.',
    },
    {
      name: adminTag(OPTIONS_AREA),
      description: 'Admin: languages, specialities, disease and review tags.',
    },
    {
      name: adminTag(CONSULTATIONS_AREA),
      description:
        'Admin: consultations (scoped by the vet), history, reassign (clears BOOKINGS_AFFECTED), cancel with full refund.',
    },
    {
      name: farmerTag(DISPENSING_AREA),
      description:
        'Farmer app: Add all to cart (pack rounding, substitution, Rx-linked cart lines) and the Rx block of the cart (C-19c).',
    },
    {
      name: adminTag(DISPENSING_AREA),
      description: 'Admin: dispense exceptions (refund + resolve) and substitutions.',
    },
    {
      name: farmerTag(REPEATS_AREA),
      description:
        'Farmer app: auto-repeat plan and cycles — pay, skip, address, clinical review, cancel remaining (C-20a).',
    },
    {
      name: farmerTag(WITHDRAWALS_AREA),
      description:
        'Farmer app: withdrawal tracker (C-20b) — start, log doses, share safe dates; public safe-dates page.',
    },
    {
      name: doctorTag(WITHDRAWALS_AREA),
      description: 'FarmX Vet app / doctor panel: residue clearance.',
    },
    {
      name: farmerTag(NUDGES_AREA),
      description: 'Farmer app: reminder pop-up on app open — dismiss, snooze.',
    },
    {
      name: farmerTag(LABS_AREA),
      description:
        'Farmer app: lab tests — categories, catalog, pickup slots, book + pay, My tests, details + timeline + results, PDF certificate, cancel, consent to vet requests.',
    },
    {
      name: doctorTag(LABS_AREA),
      description:
        'FarmX Vet app / doctor panel: request lab tests for a patient (farmer consent), catalog, slots.',
    },
    {
      name: adminTag(LABS_AREA),
      description:
        'Admin: labs, categories, tests, pickup slots, bookings (tracking, kit, results maker-checker, cancel, re-pickup).',
    },
    {
      name: farmerTag(REVIEWS_AREA),
      description: 'Farmer app: rate a consultation (Reviews), the reviews of a vet (See all).',
    },
    { name: doctorTag(REVIEWS_AREA), description: 'FarmX Vet app / doctor panel: my reviews.' },
    {
      name: adminTag(REVIEWS_AREA),
      description: 'Admin: review moderation (hide / unhide adjust the rating).',
    },
    { name: doctorTag(REPORTS_AREA), description: 'FarmX Vet app / doctor panel: my stats.' },
    {
      name: adminTag(REPORTS_AREA),
      description: 'Admin: vet performance, fee statement, antimicrobial use.',
    },
    { name: adminTag(SETTINGS_AREA), description: 'Admin: typed vet settings.' },
  ],
});
