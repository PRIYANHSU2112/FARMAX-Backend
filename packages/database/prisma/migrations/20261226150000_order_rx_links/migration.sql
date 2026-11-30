-- D-63 phase 6: cart and order lines remember the vet prescription line they dispense.
-- AlterTable
ALTER TABLE "cart_items" ADD COLUMN "rxId" UUID,
ADD COLUMN "rxItemId" UUID;

-- AlterTable
ALTER TABLE "order_lines" ADD COLUMN "rxId" UUID,
ADD COLUMN "rxItemId" UUID;

-- CreateIndex
CREATE INDEX "order_lines_rxId_idx" ON "order_lines"("rxId");

-- Both or neither.
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_rx_chk" CHECK (("rxId" IS NULL) = ("rxItemId" IS NULL));
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_rx_chk" CHECK (("rxId" IS NULL) = ("rxItemId" IS NULL));
