import Joi from 'joi';

import { MEDIA_KINDS } from './media.types.js';

/** POST /upload — the file itself is multipart (validated by content, not by Joi). */
export const uploadSchema = {
  querystring: Joi.object({
    type: Joi.string()
      .valid(...MEDIA_KINDS)
      .description('Optional: expected kind. 422 when the file is something else.')
      .meta({ className: 'MediaKind' }),
    purpose: Joi.string()
      .valid(
        'support',
        'staff_document',
        'wms_document',
        'wms_evidence',
        'gate_document',
        'vet_document',
        'vet_clinical',
        'driver_document',
        'logistics_evidence',
        'bank_proof',
        'vendor_document',
        'vendor_kyc',
        'ad_creative',
      )
      .description(
        'ad_creative = PUBLIC ad image (kept at full size up to 2400 px, WebP) or MP4 for ads-service (D-73): the answer adds sha256 and a signed receipt (1 h) that the vendor sends to /v1/vendor/ads/creatives/{id}/renditions. Every other purpose is a PRIVATE upload (photo / PDF up to 10 MB, no public URL), returns a signed `receipt`: support = ticket evidence for support-service; staff_document = warehouse staff ID / address proof / photo for warehouse-service (D-56); wms_document = COA, proof of delivery, compliance documents, challans, ASN documents and weigh slips for warehouse-service (D-57, D-74); wms_evidence = receiving, variance, cycle-count and bin-exception photos for warehouse-service (D-74); gate_document = gate & weighbridge documents (PO, challan, e-way bill, RC book, permit, insurance, driver licence, weigh slip) for warehouse-service (D-62): up to 25 MB, PDF / JPEG / PNG / TIFF; vet_document = vet registration / degree certificates and freelance-application files for vet-service (D-63); vet_clinical = consultation photos, MP4 video (up to 50 MB, the only private purpose that takes video) and PDFs for vet-service. driver_document = driver / vehicle documents, logistics_evidence = pickup and delivery evidence photos, bank_proof = passbook / cancelled cheque (deleted after the bank is verified) for logistics-service (D-67). vendor_document = vendor tax invoices, agreements, licences and dispatch papers; vendor_kyc = onboarding KYC files (both D-79, vendor-service). The receipt carries sha256 (received bytes) and storedSha256 (stored object). PDFs are virus-scanned.',
      ),
  }),
};
