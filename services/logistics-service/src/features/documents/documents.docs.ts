import type { RouteDocs } from '@farmx/common/server';

import {
  AUTH_DRIVER,
  AUTH_STAFF,
  DRIVER_TAG,
  IDEMPOTENCY_HEADER,
  IDS,
  tagOf,
} from '../../docs/shared.js';
import type { Audience } from '../../middleware/guards.js';

export const DOCUMENTS_AREA = 'Documents';

const doc = {
  id: IDS.document,
  ownerType: 'DRIVER',
  ownerId: IDS.driver,
  warehouseId: IDS.warehouse,
  docType: 'DRIVING_LICENCE',
  status: 'UNDER_REVIEW',
  numberMasked: 'XXXXXXXXXXX4521',
  validUntil: '2031-05-14',
  fileName: 'licence.jpg',
  contentType: 'image/jpeg',
  size: 412_330,
  rejectReason: null,
  submittedByType: 'DRIVER',
  submittedAt: '2026-12-02T06:10:00.000Z',
  reviewedAt: null,
  version: 0,
};

const RULES =
  'Per type: `DRIVING_LICENCE` (number + validUntil), `COLD_CHAIN_TRAINING` (validUntil, number optional), `AADHAAR` (`aadhaarLast4` only — upload a MASKED copy; the full number is refused), `PAN` (number `ABCDE1234F`, no expiry; one live driver per PAN → 409 `PAN_IN_USE`), `VEHICLE_INSURANCE` / `VEHICLE_PERMIT` / `PUC` / `VEHICLE_FITNESS` (number + validUntil, for a vehicle). An already-expired validUntil → 422 `DOCUMENT_EXPIRED`. A new submission replaces the one still under review; the VERIFIED one stays valid until the new one is approved.';

const SUBMIT_ERRORS = {
  409: [
    {
      summary: 'PAN of another driver',
      message: 'This PAN belongs to another driver',
      details: { reason: 'PAN_IN_USE' },
    },
    {
      summary: 'Double submit',
      message: 'This document is being submitted; try again',
      details: { reason: 'SUBMISSION_IN_PROGRESS' },
    },
  ],
  422: [
    {
      summary: 'Expired',
      message: 'This document has already expired; upload the renewed one',
      details: { reason: 'DOCUMENT_EXPIRED' },
    },
    {
      summary: 'Aadhaar number sent',
      message: 'Validation failed',
      details: {
        issues: [
          { path: 'body.number', message: 'Never send the Aadhaar number; send aadhaarLast4' },
        ],
      },
    },
  ],
};

const slot = {
  docType: 'DRIVING_LICENCE',
  required: true,
  coldOnly: false,
  status: 'VERIFIED',
  dueInDays: 1624,
  current: { ...doc, status: 'VERIFIED', reviewedAt: '2026-12-02T09:00:00.000Z', version: 1 },
  pending: null,
  lastRejection: null,
};

export const driverDocumentsDocs: { mine: RouteDocs; one: RouteDocs; submit: RouteDocs } = {
  mine: {
    tag: DRIVER_TAG(DOCUMENTS_AREA),
    summary: 'My documents',
    description:
      'The "My Documents" screen: one slot per type for the driver (DL, cold-chain training, Aadhaar, PAN) and for the default vehicle (insurance, permit, PUC, fitness). `status`: VERIFIED · UNDER_REVIEW · REJECTED (see `lastRejection.reason`) · EXPIRED · MISSING. `required` / `coldOnly` come from the eligibility setting; `dueInDays` counts down to valid-until.',
    auth: AUTH_DRIVER,
    rateLimit: '120 reads per user per minute',
    success: {
      status: 200,
      description: 'Slots',
      example: {
        success: true,
        data: {
          driver: { items: [slot] },
          vehicle: {
            vehicleId: IDS.vehicle,
            regNo: 'AP39TX4521',
            items: [{ ...slot, docType: 'PUC', status: 'MISSING', dueInDays: null, current: null }],
          },
        },
      },
    },
  },
  one: {
    tag: DRIVER_TAG(DOCUMENTS_AREA),
    summary: 'One of my documents (with file link)',
    description: 'Includes `fileUrl`, a 5-minute signed link to the uploaded file.',
    auth: AUTH_DRIVER,
    rateLimit: '120 reads per user per minute',
    success: {
      status: 200,
      description: 'Document',
      example: {
        success: true,
        data: { ...doc, fileUrl: 'https://cdn.example/private/driver/…?X-Amz-Signature=…' },
      },
    },
    errors: [404],
  },
  submit: {
    tag: DRIVER_TAG(DOCUMENTS_AREA),
    summary: 'Upload a document',
    description: `Upload the file first (\`POST /v1/upload?purpose=driver_document\`), then send its receipt with the details. Vehicle documents are for your default vehicle. Goes to review (another person approves). ${RULES}`,
    auth: AUTH_DRIVER,
    rateLimit: '60 writes per user per minute',
    headers: IDEMPOTENCY_HEADER,
    requestExample: {
      docType: 'DRIVING_LICENCE',
      number: 'AP39 2019 0004521',
      validUntil: '2031-05-14',
      receipt: 'eyJwdXJwb3NlIjoiZHJpdmVyX2RvY3VtZW50Ii4uLn0.c2lnbmF0dXJl',
    },
    success: {
      status: 201,
      description: 'Submitted (UNDER_REVIEW)',
      example: { success: true, data: doc },
    },
    errors: [409, 422],
    errorExamples: {
      ...SUBMIT_ERRORS,
      422: [
        ...SUBMIT_ERRORS[422],
        {
          summary: 'No default vehicle',
          message: 'No vehicle is assigned to you; ask Dispatch to set one',
          details: { reason: 'NO_DEFAULT_VEHICLE' },
        },
      ],
    },
  },
};

export const documentsDocs = (
  aud: Audience,
): {
  list: RouteDocs;
  detail: RouteDocs;
  submit: RouteDocs;
  approve: RouteDocs;
  reject: RouteDocs;
} => ({
  list: {
    tag: tagOf(aud, DOCUMENTS_AREA),
    summary: 'Documents (review queue)',
    description:
      "Newest first. `status=UNDER_REVIEW` is the review queue. Scope = the owner's home warehouse (pool drivers / vehicles: GLOBAL only). `ownerLabel` = driver name or vehicle reg. no.",
    auth: AUTH_STAFF(aud),
    permission: 'drivers.view',
    success: {
      status: 200,
      description: 'Documents',
      paginated: true,
      example: {
        success: true,
        data: [{ ...doc, ownerLabel: 'Ravi Kumar' }],
        meta: { nextCursor: null, limit: 20 },
      },
    },
    errors: [422],
  },
  detail: {
    tag: tagOf(aud, DOCUMENTS_AREA),
    summary: 'Document detail (review screen)',
    description:
      '`fileUrl` (5-minute link) and both file hashes. `number` is the typed number in full ONLY for a reviewer (`drivers.documents_review` here) while the document is UNDER_REVIEW, to compare with the image; otherwise null. `canReview` = you may approve / reject (you did not upload it).',
    auth: AUTH_STAFF(aud),
    permission: 'drivers.view',
    success: {
      status: 200,
      description: 'Document',
      example: {
        success: true,
        data: {
          ...doc,
          number: 'AP3920190004521',
          sha256: 'a3f1…',
          storedSha256: 'a3f1…',
          submittedBy: IDS.user,
          reviewedBy: null,
          canReview: true,
          fileUrl: 'https://cdn.example/private/driver/…?X-Amz-Signature=…',
        },
      },
    },
    errors: [404],
  },
  submit: {
    tag: tagOf(aud, DOCUMENTS_AREA),
    summary: 'Upload a document for a driver or vehicle',
    description: `Staff upload (e.g. company vehicles, drivers without the app). \`ownerId\` = driverId for driver documents, vehicleId for vehicle documents. ${RULES}`,
    auth: AUTH_STAFF(aud),
    permission: 'logistics.fleet_manage',
    headers: IDEMPOTENCY_HEADER,
    requestExample: {
      ownerId: IDS.vehicle,
      docType: 'PUC',
      number: 'AP0392210451',
      validUntil: '2027-06-01',
      receipt: 'eyJwdXJwb3NlIjoiZHJpdmVyX2RvY3VtZW50Ii4uLn0.c2lnbmF0dXJl',
    },
    success: {
      status: 201,
      description: 'Submitted (UNDER_REVIEW)',
      example: {
        success: true,
        data: {
          ...doc,
          ownerType: 'VEHICLE',
          ownerId: IDS.vehicle,
          docType: 'PUC',
          submittedByType: 'STAFF',
        },
      },
    },
    errors: [404, 409, 422],
    errorExamples: SUBMIT_ERRORS,
  },
  approve: {
    tag: tagOf(aud, DOCUMENTS_AREA),
    summary: 'Approve a document',
    description:
      'Four-eyes: the uploader can never approve (403 `SAME_PERSON`). The old VERIFIED document of this type is superseded; PAN / Aadhaar last 4 are copied to the driver; eligibility is recomputed and sent to warehouse (trip guards). An expired document → 422 `DOCUMENT_EXPIRED`. Optimistic lock with `expectedVersion`.',
    auth: AUTH_STAFF(aud),
    permission: 'drivers.documents_review',
    requestExample: { expectedVersion: 0 },
    success: {
      status: 200,
      description: 'VERIFIED',
      example: {
        success: true,
        data: { ...doc, status: 'VERIFIED', reviewedAt: '2026-12-02T09:00:00.000Z', version: 1 },
      },
    },
    errors: [404, 409, 422],
    errorExamples: {
      409: [
        {
          summary: 'Already decided',
          message: 'This document is VERIFIED',
          details: { reason: 'NOT_UNDER_REVIEW', status: 'VERIFIED' },
        },
        {
          summary: 'PAN of another driver',
          message: 'This PAN belongs to another driver',
          details: { reason: 'PAN_IN_USE' },
        },
        {
          summary: 'Changed meanwhile',
          message: 'This was changed by someone else; reload and try again',
          details: { reason: 'VERSION_CONFLICT', currentVersion: null },
        },
      ],
    },
  },
  reject: {
    tag: tagOf(aud, DOCUMENTS_AREA),
    summary: 'Reject a document',
    description:
      'The driver sees the reason on "My Documents" and uploads again. A VERIFIED document of the same type (if any) stays valid. Audited.',
    auth: AUTH_STAFF(aud),
    permission: 'drivers.documents_review',
    requestExample: {
      reason: 'Photo is blurred; the expiry date is not readable',
      expectedVersion: 0,
    },
    success: {
      status: 200,
      description: 'REJECTED',
      example: {
        success: true,
        data: {
          ...doc,
          status: 'REJECTED',
          rejectReason: 'Photo is blurred; the expiry date is not readable',
          version: 1,
        },
      },
    },
    errors: [404, 409],
  },
});
