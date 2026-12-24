# DESTHER PHARMACY — Vercel + Neon cloud foundation

This is the dedicated DESTHER PHARMACY cloud build. It is isolated from the existing DESTHER Vercel project and Neon database.

## Architecture

- `index.html`: offline-first PharmaMart user interface (IndexedDB remains the local working copy), including branch-filtered stock movement history for receipts, adjustments, FEFO sales and returns.
- `api/health.js`: Vercel health endpoint that checks the Neon database.
- `api/auth/register.js`: creates a shop organisation, its first branch and the first owner account.
- `api/auth/login.js`: authenticates a shop owner against the organisation account code.
- `api/sync.js`: authenticated, organisation- and branch-scoped record sync endpoint with server-enforced staff-role read/write permissions, per-record payload limits, and cloud sync for stock movement history and supplier invoice allocations.
- `api/purchase-orders.js`: branch-scoped cloud purchase-order planning and order status lifecycle with duplicate-reference protection and audit events. Goods receiving is handled separately so stock and accounting cannot be updated by a status-only action.
- `lib/purchase-order-receipts.js`: transactional goods-receipt handler routed through `api/purchase-orders.js`, with idempotency keys, cumulative quantity checks, supplier batch details, cloud product stock updates and receipt recovery lookup. Keeping it in the shared library avoids exceeding Vercel Hobby's 12-function deployment limit.
- Supplier invoice management is stored in the synced `supplierInvoices` and `supplierAllocations` stores. It supports invoice registration, partial and multi-invoice payment allocations, supplier credit notes and printable chronological statements. Supplier payments and credits post balanced Accounts Payable journals; invoice registration does not re-post goods-receipt journals.
- Supplier reconciliation and accounts-payable ageing are provided in the Supplier Payments workspace: current, 1–30, 31–60, 61–90 and over-90-day ageing; overdue invoice alerts; 7/14/30-day payment forecasts; supplier balance summaries; and statement-to-ledger comparisons saved with a reconciliation result. Supplier reconciliation snapshots sync by branch in `supplierReconciliations`.
- `api/backups.js`: branch-scoped cloud snapshots with SHA-256 integrity verification and retention of the latest 30 snapshots per branch.
- `lib/`: Neon connection pool, HTTP helpers and HMAC token/password helpers.
- `db/schema.sql`: database schema already applied to the dedicated Neon project.

## Existing cloud resources provisioned

- Vercel project: `pharmamart-cloud`
- Neon project: `pharmamart` (PostgreSQL 17, AWS London)
- Vercel environment variables configured: `DATABASE_URL` and `AUTH_SECRET` (both protected server-side secrets).
- DESTHER project/database were not changed.

## Deployment

Deploy this folder as the root of the `pharmamart-cloud` Vercel project. It requires Node.js 24.x and installs `pg` from `package.json`. Vercel project environment variables are already configured for Production, Preview and Development.

After deployment, verify `https://YOUR-PHARMAMART-DOMAIN/api/health` returns `{ "ok": true }`.

## First shop setup

1. Open PharmaMart and go to **Cloud Synchronisation**.
2. Enter the business name, main branch name, owner's full name, username and a password of at least 12 characters.
3. Select **Create shop account**. The app returns a unique shop account code; keep it safe.
4. On another device, enter the shop account code, username and password, then select **Sign in**.
5. Use **Sync now** on both devices.

The cloud owner account is separate from the local device owner login. Local staff passwords and browser sessions are never synchronised.

## Current limitations — not production-certified

- Purchasing screen supports multi-line cloud purchase orders, marking orders as ordered, cancellation, and a dedicated **Receive goods** workflow for ordered or partially received orders.
- Supplier invoice register supports duplicate supplier/invoice-number protection, due dates, optional GRN links, partial allocations, one payment across multiple invoices, over-allocation checks, credit notes against individual invoices, and printable supplier statements. These records sync by branch for owners, managers and accountants. Credit notes reduce Accounts Payable and credit Purchase Returns / Supplier Credits; physical stock returns remain a separate stock workflow.
- Supplier invoices are document-register entries only: they do not create a second payable journal when the goods receipt has already posted Inventory / Accounts Payable. Supplier invoice, allocation and reconciliation records are included in the local export and automatic snapshots. Register each supplier document once, and link it to the relevant GRN where applicable.
- Goods receipt is committed transactionally in Neon: the PO is locked, outstanding quantities are checked, the idempotency key is enforced, the PO cumulative received quantities/status are updated, and cloud product stock plus weighted-average cost are updated in the same transaction.
- The receiving screen captures actual quantities, supplier batch/lot numbers, expiry dates, receipt date and supplier invoice/delivery-note reference. Local IndexedDB applies the returned receipt in one multi-store transaction, creating batch records, GRN/purchase history, stock movement records and a balanced Inventory / Input VAT / Accounts Payable journal.
- Product catalogue synchronisation is required before PO creation/receipt so the server can safely update the matching cloud product by SKU (or name when SKU is blank). Duplicate or ambiguous cloud product matches are rejected rather than guessed.
- The server receipt key and a locally persisted pending-receipt key allow a retry or later sign-in to recover the same committed receipt without posting it twice. Concurrent receipts are serialised by the purchase-order row lock and product row locks.
- Zero-value receipt lines update quantity and batch records but do not create a zero-value journal; they do not create a supplier payable amount.
- General sync still uses per-record last-write-wins timestamps and does not provide a full conflict-review workflow. Purchase-order goods receipt is a separately transactional exception; authenticated multi-device and failure-recovery tests are still required.
- Stock movement history is recorded locally, included in local JSON/automatic backups, and now synchronises to the cloud for owner, manager, pharmacist, storekeeper and accountant roles. It remains separate from the cloud backup snapshot payload; use local backup exports for a full movement-history archive.
- Cloud backups created before SHA-256 checksums were introduced are marked legacy-unverified; new cloud backups are integrity-checked before they are returned for restore.
- Sync is scoped to the first branch assigned to the cloud login. Branch switching, staff invitations/branch permissions and branch-aware consolidated reporting are not yet implemented in this adapter.
- Deletion tombstones are not yet generated by the local UI; deleting a local record may not delete its cloud copy.
- Local numeric IDs are device-specific; the sync adapter preserves local IDs and uses stable `_syncKey` values to match records across devices.
- Before using live patient, prescription, controlled-medicine or other sensitive records, complete a security/privacy review, add rate limiting and stronger account recovery, test backup/restore, and validate all Ghana regulatory workflows.

## Local development

```bash
npm install
# Set DATABASE_URL and AUTH_SECRET in your local environment
npm run dev
```

The Vercel CLI is required for `npm run dev` (or run `vercel dev` directly).