-- D-76 P4: completed-order facts (farmX-matrix #36–#41), filled by the daily-rollup job.
CREATE TABLE "warehouse_order_daily" (
    "orderId" UUID NOT NULL,
    "day" DATE NOT NULL,
    "nodeId" UUID NOT NULL,
    "shipments" INTEGER NOT NULL,
    "onTime" BOOLEAN,
    "inFull" BOOLEAN NOT NULL,
    "firstFill" BOOLEAN NOT NULL,
    "damaged" BOOLEAN NOT NULL,
    "docsComplete" BOOLEAN NOT NULL,
    "cycleMin" INTEGER,
    "failedAttempts" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "warehouse_order_daily_pkey" PRIMARY KEY ("orderId")
);

CREATE INDEX "warehouse_order_daily_day_nodeId_idx" ON "warehouse_order_daily"("day", "nodeId");
