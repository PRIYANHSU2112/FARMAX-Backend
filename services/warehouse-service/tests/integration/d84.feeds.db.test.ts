import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, buildTestApp, feedRows, randomCode } from './harness.js';

/** D-84 feeds for the books: which goods FarmX bought itself, and which units it lost or claims. */
let app: FastifyInstance;
const db = () => app.diContainer.resolve('db');
const W = randomUUID();
const VENDOR = randomUUID();
const OWN = randomUUID(); // FarmX buys it
const SOR = randomUUID(); // stays the vendor's until it is sold
const by = randomUUID();
const no = (prefix: string) => randomCode(prefix).slice(0, 20);
const mine = async <T extends { warehouseId: string }>(path: string, limit?: number) =>
  (await feedRows<T>(app, path, limit)).filter((r) => r.warehouseId === W);

describe.skipIf(DB_URL === undefined)('D-84 feeds for accounting (Postgres)', () => {
  let receivingId = '';
  beforeAll(async () => {
    app = await buildTestApp();
    await db().wmsVendor.create({
      data: { id: VENDOR, code: no('V'), name: 'Agro Supplies', gstin: '37AAACI1681G1ZN' },
    });
    await db().wmsVendorVariant.create({
      data: { vendorId: VENDOR, variantId: SOR, ownershipModel: 'SOR' },
    });
    const cn = await db().wmsReceipt.create({
      data: {
        cnNo: no('CN'),
        warehouseId: W,
        sourceType: 'VENDOR',
        idempotencyKey: randomUUID(),
        lines: {
          create: [OWN, SOR].map((variantId, i) => ({
            lineNo: i + 1,
            variantId,
            batchId: randomUUID(),
            qty: 10,
            ownerType: i === 0 ? ('FARMX' as const) : ('SOR' as const),
            initialStatus: 'AVAILABLE' as const,
          })),
        },
      },
    });
    receivingId = (
      await db().wmsReceiving.create({
        data: {
          rcvNo: no('RCV'),
          warehouseId: W,
          vendorId: VENDOR,
          vendorName: 'Agro Supplies',
          status: 'GRN_POSTED',
          createdBy: by,
          lines: {
            create: [OWN, SOR].map((variantId, i) => ({
              lineNo: i + 1,
              variantId,
              countedQty: 10,
              receiptId: cn.id,
              receiptLineNo: i + 1,
            })),
          },
        },
      })
    ).id;
  });
  afterAll(async () => {
    await app.close();
  });

  it('supplier bill of a mixed receipt: only what FarmX owns is its purchase', async () => {
    const line = (variantId: string, amountPaise: number, invoiceQty = 10) => ({
      variantId,
      sku: 'X-1',
      name: 'Mash',
      grnQty: 10,
      invoiceQty,
      ratePaise: amountPaise / 10,
      amountPaise,
    });
    const invoice = await db().wmsSupplierInvoice.create({
      data: {
        docNo: no('SI'),
        warehouseId: W,
        receivingId,
        vendorId: VENDOR,
        vendorName: 'Agro Supplies',
        rcvNo: 'RCV-1',
        invoiceNo: 'AG/26/118',
        invoiceDate: new Date('2026-12-10'),
        lines: [line(OWN, 50_000), line(SOR, 30_000), line(randomUUID(), 0, 0)],
        taxablePaise: 80_000n,
        taxPaise: 4_000n,
        totalPaise: 84_000n,
        status: 'VERIFIED',
        capturedBy: by,
        capturedAt: new Date(),
      },
    });
    expect(await mine('supplier-invoices')).toEqual([]);
    await db().wmsSupplierInvoice.update({
      where: { id: invoice.id },
      data: { status: 'POSTED', postedAt: new Date() },
    });
    const [row, ...others] = await mine<{ warehouseId: string; lines: object[] }>(
      'supplier-invoices',
    );
    expect(others).toEqual([]);
    expect(row).toMatchObject({
      id: invoice.id,
      invoiceNo: 'AG/26/118',
      invoiceDate: '2026-12-10',
      vendorGstin: '37AAACI1681G1ZN',
      totalPaise: 84_000,
    });
    // A product that was not billed has no line.
    expect(row?.lines).toMatchObject([
      { variantId: OWN, amountPaise: 50_000, owned: true },
      { variantId: SOR, amountPaise: 30_000, owned: false },
    ]);
  });

  it('debit notes: by the receipt, by the vendor return, else by the usual terms of the vendor', async () => {
    const note = (status: 'APPROVED' | 'DRAFT', extra: object, variants: (string | null)[]) =>
      db().wmsDebitNote.create({
        data: {
          dnNo: no('DN'),
          warehouseId: W,
          vendorId: VENDOR,
          status,
          reason: 'Torn bags',
          createdBy: by,
          ...(status === 'APPROVED' ? { decidedAt: new Date('2026-12-12T10:00:00Z') } : {}),
          lines: {
            create: variants.map((variantId, i) => ({
              lineNo: i + 1,
              kind: variantId === null ? 'HANDLING' : 'ITEM',
              variantId,
              description: 'Mash 50 kg',
              qty: 2,
              rate: '100.50',
              gstRate: '5.00',
              amount: '201.00',
              tax: '10.05',
            })),
          },
          ...extra,
        },
      });
    const receipt = await note('APPROVED', { receivingId }, [OWN, SOR, null]);
    const returned = await note('APPROVED', {}, [SOR]);
    await db().wmsVendorReturn.create({
      data: {
        rtvNo: no('RTV'),
        warehouseId: W,
        vendorId: VENDOR,
        source: 'DAMAGE',
        reason: 'Bought by FarmX, sent back',
        qty: 2,
        valuePaise: 20_100n,
        debitNoteId: returned.id,
        createdBy: by,
      },
    });
    const terms = await note('APPROVED', {}, [SOR, OWN]);
    await note('DRAFT', { receivingId }, [OWN]);

    const rows = await mine<{ id: string; warehouseId: string; lines: { owned: boolean }[] }>(
      'debit-notes',
    );
    const owned = (id: string) => rows.find((r) => r.id === id)?.lines.map((l) => l.owned);
    expect(rows).toHaveLength(3);
    // A handling charge has no product: FarmX's when anything of the receipt is.
    expect(owned(receipt.id)).toEqual([true, false, true]);
    expect(owned(returned.id)).toEqual([true]);
    // Not in the vendor's product list = bought.
    expect(owned(terms.id)).toEqual([false, true]);
    expect(rows.find((r) => r.id === receipt.id)).toMatchObject({
      dnNo: receipt.dnNo,
      vendorName: 'Agro Supplies',
      decidedAt: '2026-12-12T10:00:00.000Z',
      lines: [
        { kind: 'ITEM', qty: 2, gstRateBp: 500, amountPaise: 20_100, taxPaise: 1_005 },
        {},
        {},
      ],
    });
  });

  it('lost units: only FarmX’s own, each once, whatever the page size; the write-off keeps its price', async () => {
    const writeOff = await db().wmsWriteOff.create({
      data: {
        woNo: no('WO'),
        warehouseId: W,
        variantId: OWN,
        batchId: randomUUID(),
        source: 'DAMAGE',
        reasonCode: 'DAMAGE',
        reason: 'Wet bags',
        qty: 3,
        valuePaise: 13_500n,
        createdBy: by,
        lines: {
          create: [
            {
              lineNo: 1,
              positionId: randomUUID(),
              fromStatus: 'DAMAGED',
              ownerType: 'FARMX',
              qty: 3,
              unitCostPaise: 4_500n,
              costBasis: 'MANUAL',
              valuePaise: 13_500n,
              borneBy: 'FARMX',
            },
          ],
        },
      },
    });
    const at = new Date();
    const move = (
      ownerType: 'FARMX' | 'SOR' | 'LOSS_BOOKED',
      refType: string,
      qty: number,
      refId: string | null = null,
    ) => ({
      warehouseId: W,
      variantId: OWN,
      batchId: randomUUID(),
      ownerType,
      type: 'WRITE_OFF' as const,
      fromStatus: 'DAMAGED' as const,
      toStatus: 'WRITTEN_OFF' as const,
      qty,
      refType,
      refId,
      refNo: refType === 'WRITE_OFF' ? writeOff.woNo : 'X',
      createdAt: at,
    });
    await db().wmsStockMovement.createMany({
      data: [
        move('FARMX', 'WRITE_OFF', 3, writeOff.id),
        move('FARMX', 'ADJUSTMENT', 2),
        move('FARMX', 'DSP', 9), // rejected at receipt: the debit note says it
        move('FARMX', 'CUTOVER', 9), // the opening stock take
        move('SOR', 'WRITE_OFF', 9, writeOff.id), // paid through the vendor's title event
        move('LOSS_BOOKED', 'WRITE_OFF', 9, writeOff.id), // its cost is in the books already
      ],
    });
    const missing = (status: string, ownerType: string, borneBy: string) => ({
      caseNo: no('LC'),
      shipmentId: randomUUID(),
      shipmentNo: 'SHP-1',
      orderId: randomUUID(),
      warehouseId: W,
      kind: 'LOST',
      status,
      units: 6,
      valuePaise: 1n,
      borneBy,
      decidedAt: at,
      lines: [
        { variantId: OWN, ownerType, qty: 1 },
        { variantId: SOR, ownerType: 'SOR', qty: 5 },
      ],
    });
    await db().wmsLossCase.createMany({
      data: [
        missing('CONFIRMED', 'FARMX', 'LOGISTICS'),
        missing('CONFIRMED', 'SOR', 'FARMX'), // vendor stock only
        missing('SUBMITTED', 'FARMX', 'FARMX'),
      ],
    });
    interface Loss {
      id: string;
      warehouseId: string;
      kind: string;
      borneBy: string;
      lines: { variantId: string; qty: number; unitCostPaise: number }[];
    }
    const rows = await mine<Loss>('stock-losses');
    const seen = rows
      .map((r) => [r.kind, r.borneBy, ...r.lines.map((l) => [l.qty, l.unitCostPaise].join(' × '))])
      .sort((a, b) => a.join().localeCompare(b.join()));
    // Never bought at this warehouse: no price is known, the write-off form had one.
    expect(seen).toEqual([
      ['LOSS', 'FARMX', '2 × 0'],
      ['LOSS', 'FARMX', '3 × 4500'],
      ['LOSS', 'LOGISTICS', '1 × 0'],
    ]);
    expect((await mine<Loss>('stock-losses', 1)).map((r) => r.id)).toEqual(rows.map((r) => r.id));
  });
});
