# accounting-service (D-84)

The general ledger of FarmX, on :3021 (`/v1/admin/accounting/*`, Swagger tag **Admin Accounting**).
Double entry in whole paise. Step 1 of 10 is built: the books, entries made by hand, months and test mode.
Sales, purchases, tax and reports join in later steps.

## Rules the database keeps by itself

Migration `20261231620010_accounting_ledger`. They hold even when code is wrong:

- Every journal balances at COMMIT (debits = credits = its total, 2 lines or more).
- Posted journals and lines are never changed or deleted. A mistake is corrected by a reversing entry.
- Only the ledger's own trigger writes `acc_balances` and `acc_party_balances`.
- Nothing posts on or before a locked month, also not in a month that never had an entry.
- In LIVE books nothing posts before the start date, nothing can be cleared, and LIVE never goes back to TEST.
- A voucher or a reopen request is never approved by the person who made it (Super Admin included).
- The audit trail only grows.

## Posting

`LedgerService.post(tx, entries)` is the **only** way into the ledger. Call it inside the transaction of
the fact it records. `sourceKey` names the fact (`voucher:<id>`), so a repeat returns the entry that is
already there. Postings run one at a time (advisory lock), which gives continuous numbers `JV-2627-000001`.

Balances are kept per account × month × GSTIN and per party × account × month. A running balance is the
whole earlier months plus the lines of the current month, so a page costs the same in year five.

## Test books and Rebuild

The books start in TEST mode, and every Accounting page says so. **Rebuild** clears the entries, opens every
month and posts everything again from its records (approved vouchers today). A new feed adds its entries to
`BooksService.rebuildIn`. Going LIVE is not in the panel yet: it comes after the accountant has checked one
real month (STOP B in the plan).

## Who may do what

| Permission           | Allows                                                                        |
| -------------------- | ----------------------------------------------------------------------------- |
| `accounting.view`    | Read everything                                                               |
| `accounting.manage`  | Accounts, parties, make / cancel / reverse entries                            |
| `accounting.approve` | Approve or reject entries of someone else; withdraw test opening balances     |
| `accounting.close`   | Lock a month, ask to reopen it, settings, Rebuild                             |
| `accounting.reopen`  | Decide on a reopen request, **only together with the Managing Director role** |
| `accounting.export`  | Downloads (later step)                                                        |

`db:seed` adds two fixed roles: **Managing Director** (view, reopen) and **Chartered Accountant** (view,
export). Every write refuses the Chartered Accountant role, whatever else the user holds.

## Tests

```
ACCOUNTING_IT_DATABASE_URL=postgresql://farmx@127.0.0.1:5434/farmx npx vitest run
```

The database must be a private test database in TEST mode: the tests rebuild its books.

## Before the first deploy

1. Migrations `20261231620000` (e-way numbers) and `20261231620010` (ledger), then `db:seed`.
2. Give the finance roles their new permissions in the Roles screen; two people need `accounting.approve`.
3. Create the Managing Director and Chartered Accountant users with these roles.
