import type { PincodeGeoRow } from './deliveryrates.types.js';

/** State name (India Post spelling, upper-cased) → GST state code (as warehouse-service STATES). */
const STATE_CODES: Readonly<Record<string, string>> = {
  'JAMMU AND KASHMIR': '01',
  'JAMMU & KASHMIR': '01',
  'HIMACHAL PRADESH': '02',
  PUNJAB: '03',
  CHANDIGARH: '04',
  UTTARAKHAND: '05',
  HARYANA: '06',
  DELHI: '07',
  RAJASTHAN: '08',
  'UTTAR PRADESH': '09',
  BIHAR: '10',
  SIKKIM: '11',
  'ARUNACHAL PRADESH': '12',
  NAGALAND: '13',
  MANIPUR: '14',
  MIZORAM: '15',
  TRIPURA: '16',
  MEGHALAYA: '17',
  ASSAM: '18',
  'WEST BENGAL': '19',
  JHARKHAND: '20',
  ODISHA: '21',
  CHHATTISGARH: '22',
  'MADHYA PRADESH': '23',
  GUJARAT: '24',
  'DADRA AND NAGAR HAVELI AND DAMAN AND DIU': '26',
  'THE DADRA AND NAGAR HAVELI AND DAMAN AND DIU': '26',
  'DADRA AND NAGAR HAVELI': '26',
  'DAMAN AND DIU': '26',
  MAHARASHTRA: '27',
  KARNATAKA: '29',
  GOA: '30',
  LAKSHADWEEP: '31',
  KERALA: '32',
  'TAMIL NADU': '33',
  PUDUCHERRY: '34',
  'ANDAMAN AND NICOBAR ISLANDS': '35',
  'ANDAMAN & NICOBAR ISLANDS': '35',
  TELANGANA: '36',
  'ANDHRA PRADESH': '37',
  LADAKH: '38',
};

/** One CSV line → fields (double-quoted fields may hold commas; "" is a quote). */
export const csvFields = (line: string): string[] => {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line.charAt(i);
    if (quoted && ch === '"' && line.charAt(i + 1) === '"') {
      cur += '"';
      i += 1;
    } else if (ch === '"') quoted = !quoted;
    else if (ch === ',' && !quoted) {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
};

const inIndia = (lat: number, lng: number) => lat >= 6 && lat <= 38 && lng >= 68 && lng <= 98;

/**
 * India Post "All India Pincode Directory" CSV (one row per post office: pincode, district,
 * statename, latitude, longitude) → one centroid per PIN: the average of its offices' coordinates
 * inside India's bounding box ("NA" and swapped / zero values are dropped). A PIN with no usable
 * office keeps null coordinates (its lanes use the district average). Bad PINs are skipped.
 */
export function pincodeCentroids(lines: Iterable<string>): {
  rows: PincodeGeoRow[];
  skipped: number;
} {
  let col: Record<'pin' | 'lat' | 'lng' | 'district' | 'state', number> | null = null;
  const acc = new Map<
    string,
    { lat: number; lng: number; n: number; district: string | null; state: string | null }
  >();
  let skipped = 0;
  for (const line of lines) {
    if (line.trim() === '') continue;
    const f = csvFields(line);
    if (col === null) {
      const h = f.map((x) => x.toLowerCase().replace(/[^a-z]/g, ''));
      const at = (...names: string[]) => h.findIndex((x) => names.includes(x));
      col = {
        pin: at('pincode', 'pin'),
        lat: at('latitude', 'lat'),
        lng: at('longitude', 'lng', 'long'),
        district: at('district', 'districtname'),
        state: at('statename', 'state'),
      };
      if (col.pin < 0 || col.lat < 0 || col.lng < 0)
        throw new Error('CSV header needs pincode, latitude and longitude columns');
      continue;
    }
    const pin = f[col.pin] ?? '';
    if (!/^[1-9]\d{5}$/.test(pin)) {
      skipped += 1;
      continue;
    }
    const e = acc.get(pin) ?? { lat: 0, lng: 0, n: 0, district: null, state: null };
    const lat = Number(f[col.lat]);
    const lng = Number(f[col.lng]);
    if (Number.isFinite(lat) && Number.isFinite(lng) && inIndia(lat, lng)) {
      e.lat += lat;
      e.lng += lng;
      e.n += 1;
    }
    e.district ??= (col.district < 0 ? '' : (f[col.district] ?? '')) || null;
    e.state ??= STATE_CODES[(col.state < 0 ? '' : (f[col.state] ?? '')).toUpperCase()] ?? null;
    acc.set(pin, e);
  }
  const round6 = (x: number) => Math.round(x * 1e6) / 1e6;
  const rows = [...acc].map(([pinCode, e]) => ({
    pinCode,
    lat: e.n === 0 ? null : round6(e.lat / e.n),
    lng: e.n === 0 ? null : round6(e.lng / e.n),
    district: e.district === null ? null : e.district.toUpperCase(),
    stateCode: e.state,
  }));
  return { rows, skipped };
}
