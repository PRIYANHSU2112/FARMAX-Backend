-- D-84: the IRN typed in by staff. An issued document stays immutable; the only change is that its
-- PDF may be made again in the same UPDATE that brings the IRN (the QR must be printed on it).
-- The IRN itself is final once it is there.
CREATE OR REPLACE FUNCTION "forbid_tax_document_change"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  mutable CONSTANT text[] := ARRAY['status', 'pdfStatus', 'pdfKey', 'pdfSha256', 'pdfAttempts',
    'pdfError', 'pdfRenderedAt', 'irn', 'ackNo', 'ackDate', 'signedQr', 'updatedAt'];
  rank_old int;
  rank_new int;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'tax documents are immutable (delete)' USING ERRCODE = 'P0001';
  END IF;
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'tax documents are immutable (only PDF / IRN / credit status may change)'
      USING ERRCODE = 'P0001';
  END IF;
  IF NEW."status" IS DISTINCT FROM OLD."status" THEN
    IF OLD."docType" = 'CREDIT_NOTE' THEN
      RAISE EXCEPTION 'a credit note never changes status' USING ERRCODE = 'P0001';
    END IF;
    rank_old := array_position(ARRAY['ISSUED', 'PARTIALLY_CREDITED', 'CREDITED'], OLD."status"::text);
    rank_new := array_position(ARRAY['ISSUED', 'PARTIALLY_CREDITED', 'CREDITED'], NEW."status"::text);
    IF rank_new < rank_old THEN
      RAISE EXCEPTION 'credit status only moves forward (% → %)', OLD."status", NEW."status"
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF OLD."irn" IS NOT NULL AND (NEW."irn", NEW."ackNo", NEW."ackDate", NEW."signedQr")
     IS DISTINCT FROM (OLD."irn", OLD."ackNo", OLD."ackDate", OLD."signedQr") THEN
    RAISE EXCEPTION 'the IRN of a document is final' USING ERRCODE = 'P0001';
  END IF;
  -- The IRN arrives now: the PDF is made again with it, under a new key.
  IF OLD."irn" IS NULL AND NEW."irn" IS NOT NULL AND NEW."pdfStatus" = 'PENDING'
     AND NEW."pdfKey" IS NULL AND NEW."pdfSha256" IS NULL THEN
    RETURN NEW;
  END IF;
  IF OLD."pdfKey" IS NOT NULL AND NEW."pdfKey" IS DISTINCT FROM OLD."pdfKey" THEN
    RAISE EXCEPTION 'the stored PDF key is final' USING ERRCODE = 'P0001';
  END IF;
  IF OLD."pdfSha256" IS NOT NULL AND NEW."pdfSha256" IS DISTINCT FROM OLD."pdfSha256" THEN
    RAISE EXCEPTION 'the stored PDF hash is final' USING ERRCODE = 'P0001';
  END IF;
  IF OLD."pdfStatus" = 'READY' AND NEW."pdfStatus" <> 'READY' THEN
    RAISE EXCEPTION 'a READY PDF never goes back' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
