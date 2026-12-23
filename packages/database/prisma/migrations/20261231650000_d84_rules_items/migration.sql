-- D-84: the CA's dated accounting rules, tax facts of products, and the GST unit code on variants.
ALTER TABLE "product_variants" ADD COLUMN "uqc" VARCHAR(3);

CREATE TABLE "acc_rules" (
    "id" UUID NOT NULL,
    "key" VARCHAR(40) NOT NULL,
    "validFrom" DATE NOT NULL,
    "value" JSONB NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "acc_rules_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "acc_items" (
    "variantId" UUID NOT NULL,
    "sku" VARCHAR(40) NOT NULL,
    "name" VARCHAR(240) NOT NULL,
    "hsn" VARCHAR(8) NOT NULL,
    "gstRateBp" INTEGER NOT NULL,
    "uqc" VARCHAR(3),
    "active" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "acc_items_pkey" PRIMARY KEY ("variantId")
);

CREATE UNIQUE INDEX "acc_rules_key_validFrom_key" ON "acc_rules"("key", "validFrom");

CREATE INDEX "acc_items_sku_idx" ON "acc_items"("sku");

CREATE INDEX "acc_items_hsn_idx" ON "acc_items"("hsn");
