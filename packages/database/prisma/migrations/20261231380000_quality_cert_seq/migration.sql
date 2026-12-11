-- D-76 P5: certificate sequence on the batch state; bumped on every quality.batch_state_changed.v1.
ALTER TABLE "quality_batch_states" ADD COLUMN "certSeq" INTEGER NOT NULL DEFAULT 0;
