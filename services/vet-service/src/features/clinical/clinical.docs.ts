import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import {
  AUTH_DOCTOR,
  AUTH_FARMER,
  IF_MATCH_HEADER,
  doctorTag,
  farmerTag,
  AUTH_STAFF,
  adminTag,
} from '../../docs/shared.js';
import { FOLLOW_UP_STATUSES, FOLLOW_UP_TYPES } from './clinical.types.js';

export const CLINICAL_AREA = 'Clinical';
const tag = farmerTag(CLINICAL_AREA);
const dTag = doctorTag(CLINICAL_AREA);

const NotesSchema = Joi.object({
  consultationId: Joi.string().required(),
  notes: Joi.object({
    history: Joi.string().allow(null),
    observations: Joi.string().allow(null),
    provisionalDiagnosis: Joi.string().allow(null),
    differentials: Joi.array().items(Joi.string()),
    advice: Joi.string().allow(null),
    finalizedAt: Joi.string().isoDate().allow(null),
    version: Joi.number().integer(),
  })
    .allow(null)
    .required(),
  addenda: Joi.array()
    .items(Joi.object({ id: Joi.string(), text: Joi.string(), createdAt: Joi.string() }))
    .required(),
}).meta({ className: 'VetClinicalNotes' });

const FollowUpSchema = Joi.object({
  followUpId: Joi.string().required(),
  type: Joi.string()
    .valid(...FOLLOW_UP_TYPES)
    .required(),
  status: Joi.string()
    .valid(...FOLLOW_UP_STATUSES)
    .required(),
  dueDate: Joi.string().allow(null).required(),
  condition: Joi.string().allow(null).required(),
  note: Joi.string().allow(null).required(),
  labTestName: Joi.string().allow(null).required(),
  vetName: Joi.string().allow(null).required(),
}).meta({ className: 'VetFollowUp' });

/** C-22c Consultation summary. */
export const SummarySchema = Joi.object({
  consultationId: Joi.string().required(),
  consultNo: Joi.string().required(),
  status: Joi.string().required(),
  vet: Joi.object({ vetId: Joi.string(), name: Joi.string().allow(null) })
    .allow(null)
    .required(),
  durationMin: Joi.number().integer().allow(null).required(),
  notesStatus: Joi.string()
    .valid('PENDING', 'FINAL')
    .required()
    .description('PENDING → "Summary pending"'),
  history: Joi.string().allow(null).required(),
  observations: Joi.string().allow(null).required(),
  provisionalDiagnosis: Joi.string().allow(null).required(),
  differentials: Joi.array().items(Joi.string()).required(),
  advice: Joi.string().allow(null).required(),
  myRating: Joi.number()
    .integer()
    .min(1)
    .max(5)
    .allow(null)
    .required()
    .description('My rating of this consult (null = not rated yet → "Rate Consult")'),
  nextSteps: Joi.array()
    .items(
      Joi.object({
        kind: Joi.string()
          .valid('RX', ...FOLLOW_UP_TYPES)
          .required(),
      }).unknown(true),
    )
    .required()
    .description(
      'RX {rxNo, status, dispensed "0 of 2"} · LAB {labTestName, status} · FIELD_VISIT {vetName, dueDate, condition, status CONDITIONAL}',
    ),
}).meta({ className: 'VetConsultSummary' });

export const clinicalDocs = {
  summary: {
    tag,
    summary: 'Consultation summary (C-22c)',
    description:
      'Duration, the vet\'s history / diagnosis / differentials / advice (only once the notes are FINAL — "Summary pending" before) and next steps (prescriptions, lab, field visit, review consult).',
    auth: AUTH_FARMER,
    errors: [404],
    success: { status: 200, description: 'Summary', data: SummarySchema },
  },
  summaryPdf: {
    tag,
    summary: 'Consultation summary PDF',
    description:
      'application/pdf (only once the notes are final: 409 SUMMARY_PENDING before). ETag.',
    auth: AUTH_FARMER,
    errors: [404, 409],
    success: { status: 200, description: 'PDF' },
  },
  notes: {
    tag: dTag,
    summary: 'My notes of a consultation',
    description: 'History, observations, provisional diagnosis, differentials, advice + addenda.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404],
    success: { status: 200, description: 'Notes', data: NotesSchema },
  },
  putNotes: {
    tag: dTag,
    summary: 'Write notes',
    description:
      'While IN_PROGRESS / COMPLETED and not final. If-Match = notes version (0 creates). Reminders at 12 h / 20 h; overdue at 24 h.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    headers: IF_MATCH_HEADER,
    errors: [404, 409, 422],
    success: { status: 200, description: 'Notes', data: NotesSchema },
  },
  finalize: {
    tag: dTag,
    summary: 'Finalize notes',
    description:
      'COMPLETED + provisional diagnosis → immutable (the farmer summary becomes FINAL). Later changes are addenda.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404, 409, 422],
    success: { status: 200, description: 'Notes', data: NotesSchema },
  },
  addendum: {
    tag: dTag,
    summary: 'Add an addendum to final notes',
    description: 'Append-only.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404, 409],
    success: { status: 200, description: 'Notes', data: NotesSchema },
  },
  addFollowUp: {
    tag: dTag,
    summary: 'Plan a follow-up',
    description:
      'FIELD_VISIT / REVIEW_CONSULT / LAB (labTestName), CONDITIONAL ("if mortality > 1 %") or CONFIRMED.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404, 409, 422],
    success: {
      status: 200,
      description: 'Follow-ups of the consultation',
      data: Joi.array().items(FollowUpSchema),
    },
  },
  moveFollowUp: {
    tag: dTag,
    summary: 'Update a follow-up',
    description: 'CONDITIONAL → CONFIRMED | NOT_NEEDED | DONE; CONFIRMED → DONE | NOT_NEEDED.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404, 409],
    success: { status: 200, description: 'Follow-up', data: FollowUpSchema },
  },
  workspace: {
    tag: dTag,
    summary: 'Consultation workspace',
    description:
      "Farm, flock + 14-day trend, consult history, the farm's prescriptions, labs (phase 7), attachments, notes, follow-ups. Purchases only with the farmer's consent (order history source = Future → items null).",
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404],
    success: { status: 200, description: 'Workspace' },
  },
  patients: {
    tag: dTag,
    summary: 'My patients',
    description: 'Farms consulted within `patientWindowDays` (latest consult first).',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    success: { status: 200, description: 'Patients' },
  },
  patient: {
    tag: dTag,
    summary: 'Patient record',
    description:
      'Farm, active flocks, consultations, prescriptions. 404 outside the patient window.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404],
    success: { status: 200, description: 'Patient' },
  },
  adminFollowUps: {
    tag: adminTag(CLINICAL_AREA),
    summary: 'Field visits and follow-ups',
    description:
      "Newest first. Filters: `status`, `type`, `vetId`, `farmId`. A WAREHOUSE grant lists the follow-ups of that warehouse's vets.",
    auth: AUTH_STAFF,
    permission: 'vets.view',
    errors: [422],
    success: {
      status: 200,
      description: 'Page',
      paginated: true,
      data: Joi.object({
        id: Joi.string().guid(),
        consultationId: Joi.string().guid(),
        consultNo: Joi.string().allow(null),
        farmId: Joi.string().guid(),
        vetId: Joi.string().guid(),
        vetName: Joi.string().allow(null),
        type: Joi.string().valid(...FOLLOW_UP_TYPES),
        status: Joi.string().valid(...FOLLOW_UP_STATUSES),
        dueDate: Joi.string().allow(null),
        condition: Joi.string().allow(null),
        note: Joi.string().allow(null),
        labTestName: Joi.string().allow(null),
        decidedAt: Joi.date().iso().allow(null),
        version: Joi.number().integer(),
        createdAt: Joi.date().iso(),
      }),
    },
  },
} satisfies Record<string, RouteDocs>;
