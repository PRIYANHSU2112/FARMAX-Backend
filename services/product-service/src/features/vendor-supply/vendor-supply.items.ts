import type { ProductsService } from '../products/index.js';

type Product = Awaited<ReturnType<ProductsService['detail']>>;
type Variant = Product['variants'][number];

/** One vendor-visible field of an item, as text (null = not filled in). */
export interface ItemField {
  key: string;
  label: string;
  value: string | null;
}

const TEMP: Record<string, string> = {
  AMB: 'Room temperature',
  AMB_CTL: 'Controlled room temperature',
  CC_REF: 'Cold chain 2–8 °C',
  CC_FRZ: 'Frozen',
  HAZ: 'Hazardous goods',
};
const text = (v: string | null | undefined): string | null => (v === null || v === undefined || v.trim() === '' ? null : v.trim());
const join = (parts: (string | null | undefined)[], sep: string): string | null => text(parts.filter((p) => text(p) !== null).join(sep));
/** "100 ml" / "1 kg × 10". */
export const packOf = (size: string, unit: string | null, unitsPerPack: number): string =>
  `${String(Number(size))} ${unit ?? ''}`.trim() + (unitsPerPack > 1 ? ` × ${String(unitsPerPack)}` : '');

/**
 * The fields a vendor checks (#49), in display order. Keys are stable: vendor-service stores the
 * sha256 of each value the vendor verified and compares it with the current one.
 */
export function itemFields(p: Product, v: Variant): ItemField[] {
  const f = (key: string, label: string, value: string | null | undefined): ItemField => ({ key, label, value: text(value) });
  const withdrawal = join(
    [p.withdrawalMeatDays === null ? null : `meat ${String(p.withdrawalMeatDays)} days`, p.withdrawalEggDays === null ? null : `eggs ${String(p.withdrawalEggDays)} days`],
    ', ',
  );
  const range = p.storageMinTempC === null && p.storageMaxTempC === null ? null : `${p.storageMinTempC ?? '…'} to ${p.storageMaxTempC ?? '…'} °C`;
  return [
    f('name', 'Product name', p.name),
    f('brand', 'Brand', p.brandName),
    f('genericName', 'Generic name', p.genericName),
    f('pack', 'Pack', packOf(v.packSize, v.packUnit.label, v.unitsPerPack)),
    f('barcode', 'Barcode', v.barcode),
    f('composition', 'Composition', join(p.ingredients.map((i) => `${i.name} ${String(Number(i.strength))} ${i.unit.label}${i.perQuantity === null ? '' : ` per ${String(Number(i.perQuantity))} ${i.perUnit?.label ?? ''}`.trimEnd()}`), '; ')),
    f('dosageForm', 'Dosage form', p.dosageForm?.label),
    f('indications', 'Indications', p.indications),
    f('dosage', 'Dosage and administration', p.dosageInstructions),
    f('contraindications', 'Contraindications', p.contraindications),
    f('precautions', 'Precautions', p.precautions),
    f('withdrawal', 'Withdrawal period', withdrawal),
    f('manufacturer', 'Manufacturer', join([p.manufacturerName, p.manufacturerAddress], ', ')),
    f('marketer', 'Marketed by', p.marketerName),
    f('schedule', 'Drug schedule', `${p.drugSchedule}${p.isPrescriptionRequired ? ' · prescription needed' : ''}`),
    f('registrationNo', 'Registration number', p.registrationNo),
    f('drugLicenseNo', 'Drug licence number', p.drugLicenseNo),
    f('manufacturingLicenseNo', 'Manufacturing licence number', p.manufacturingLicenseNo),
    f('storage', 'Storage', join([TEMP[p.temperatureClass] ?? p.temperatureClass, range, p.storageInstructions], ' · ')),
    f('shelfLife', 'Shelf life', p.shelfLifeMonths === null ? null : `${String(p.shelfLifeMonths)} months`),
    f('hsn', 'HSN code', v.hsnCode ?? p.hsnCode),
    f('gst', 'GST rate', `${String(Number(v.gstRate ?? p.gstRate))}%`),
    f('countryOfOrigin', 'Country of origin', p.countryOfOrigin),
    f('description', 'Description', p.shortDescription ?? p.description),
  ];
}

/** Published prices (#49, read-only for the vendor). Volume tiers live with pricing: Future. */
export const priceTiers = (v: Variant) => [
  { label: 'MRP', minQty: 1, price: v.mrp },
  ...(v.sellingPrice === null ? [] : [{ label: 'FarmX price', minQty: v.minOrderQty, price: v.sellingPrice }]),
];

/** What the storefront card and page show for this pack (#50). */
export function storefrontPreview(p: Product, v: Variant) {
  const images = p.media.filter((m) => m.kind === 'IMAGE');
  const image = images.find((m) => m.variantId === v.id) ?? images.find((m) => m.isPrimary) ?? images[0];
  const fields = new Map(itemFields(p, v).map((f) => [f.key, f.value]));
  const badges = [
    p.isPrescriptionRequired ? 'Prescription needed' : null,
    p.isVetConsultRequired ? 'Vet consult' : null,
    p.temperatureClass === 'CC_REF' || p.temperatureClass === 'CC_FRZ' ? 'Cold chain' : null,
    p.isAntimicrobial ? 'Antimicrobial' : null,
  ].filter((b): b is string => b !== null);
  const highlights = [
    fields.get('composition'),
    fields.get('shelfLife') === null ? null : `Shelf life ${fields.get('shelfLife') ?? ''}`,
    fields.get('storage'),
    fields.get('withdrawal') === null ? null : `Withdrawal: ${fields.get('withdrawal') ?? ''}`,
  ].filter((h): h is string => typeof h === 'string');
  return {
    title: p.name,
    subtitle: `${p.brandName} · ${fields.get('pack') ?? v.name}`,
    imageUrl: image?.url ?? null,
    badges,
    highlights,
    priceText: v.sellingPrice === null ? `MRP ₹${v.mrp}` : `₹${v.sellingPrice} (MRP ₹${v.mrp})`,
    status: p.status,
  };
}

const LABEL: Record<string, string> = {
  name: 'Product name',
  brandName: 'Brand',
  brandId: 'Brand',
  genericName: 'Generic name',
  packSize: 'Pack',
  packUnitId: 'Pack unit',
  unitsPerPack: 'Units per pack',
  barcode: 'Barcode',
  ingredients: 'Composition',
  dosageFormId: 'Dosage form',
  indications: 'Indications',
  dosageInstructions: 'Dosage and administration',
  contraindications: 'Contraindications',
  precautions: 'Precautions',
  withdrawalMeatDays: 'Withdrawal (meat)',
  withdrawalEggDays: 'Withdrawal (eggs)',
  manufacturerName: 'Manufacturer',
  manufacturerAddress: 'Manufacturer address',
  marketerName: 'Marketed by',
  drugSchedule: 'Drug schedule',
  isPrescriptionRequired: 'Prescription needed',
  registrationNo: 'Registration number',
  drugLicenseNo: 'Drug licence number',
  manufacturingLicenseNo: 'Manufacturing licence number',
  temperatureClass: 'Storage',
  storageMinTempC: 'Storage minimum °C',
  storageMaxTempC: 'Storage maximum °C',
  storageInstructions: 'Storage instructions',
  shelfLifeMonths: 'Shelf life (months)',
  hsnCode: 'HSN code',
  gstRate: 'GST rate',
  countryOfOrigin: 'Country of origin',
  shortDescription: 'Short description',
  description: 'Description',
  mrp: 'MRP',
  status: 'Status',
  isActive: 'Active',
};
/** Internal columns a vendor never sees in a diff (people, search, SEO, prices of other surfaces). */
const HIDDEN = new Set(['version', 'updatedByUserId', 'createdByUserId', 'searchText', 'seoTitle', 'seoDescription', 'attributes', 'tags', 'isFeatured', 'sortOrder', 'slug']);

const show = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v.slice(0, 2000);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(v).slice(0, 2000);
};

/** Field-by-field change of one audit row (#56): only fields a vendor may see, labelled. */
export function diffOf(before: unknown, after: unknown): { field: string; before: string | null; after: string | null }[] {
  const b = (before ?? {}) as Record<string, unknown>;
  const a = (after ?? {}) as Record<string, unknown>;
  const keys = [...new Set([...Object.keys(b), ...Object.keys(a)])].filter((k) => !HIDDEN.has(k) && LABEL[k] !== undefined);
  return keys
    .map((k) => ({ field: LABEL[k] ?? k, before: show(b[k]), after: show(a[k]) }))
    .filter((c) => c.before !== c.after);
}

const WHAT: Record<string, string> = {
  'product.create': 'Listing created',
  'product.update': 'Listing details changed',
  'product.delete': 'Listing removed',
  'product.flags': 'Listing flags changed',
  'variant.create': 'Pack added',
  'variant.update': 'Pack details changed',
  'variant.default': 'Default pack changed',
  'variant.delete': 'Pack removed',
};
/** Plain description of an audit action. */
export const whatOf = (action: string): string => WHAT[action] ?? (action.startsWith('variant.') ? 'Pack changed' : 'Listing status changed (review / publish)');
