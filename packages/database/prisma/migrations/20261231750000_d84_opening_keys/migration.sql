-- D-84: what is inside the opening balances never posts a second time.
CREATE TABLE "acc_opening_keys" (
    "sourceKey" VARCHAR(120) NOT NULL,

    CONSTRAINT "acc_opening_keys_pkey" PRIMARY KEY ("sourceKey")
);

-- They change only while the books are in test mode (opening balances approved or withdrawn).
CREATE FUNCTION "acc_test_books_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT "ledgerMode" FROM "acc_settings" WHERE "id" = 1) <> 'TEST' THEN
    RAISE EXCEPTION 'the opening balances of the live books are fixed' USING ERRCODE = '42501';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER "acc_opening_keys_guard" BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON "acc_opening_keys"
  FOR EACH STATEMENT EXECUTE FUNCTION "acc_test_books_only"();
