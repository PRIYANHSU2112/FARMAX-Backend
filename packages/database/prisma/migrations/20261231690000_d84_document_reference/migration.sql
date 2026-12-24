-- D-84: the other number people look a document up by (the vendor's own invoice, the bank UTR), and
-- room for the kind of a vendor bill or charge in "section" (longer VARCHAR = catalog change only).
ALTER TABLE "acc_documents" ADD COLUMN "reference" VARCHAR(40);
ALTER TABLE "acc_documents" ALTER COLUMN "section" TYPE VARCHAR(16);
