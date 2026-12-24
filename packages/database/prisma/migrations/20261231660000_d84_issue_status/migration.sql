-- D-84: an item of "Needs attention" is OPEN, RESOLVED (its cause is gone) or CLOSED (by a person, with a note).
UPDATE "acc_issues" SET "status" = 'RESOLVED' WHERE "status" = 'DONE';
ALTER TABLE "acc_issues" DROP CONSTRAINT "acc_issues_chk";
ALTER TABLE "acc_issues" ADD CONSTRAINT "acc_issues_chk" CHECK ("status" IN ('OPEN', 'RESOLVED', 'CLOSED'));
