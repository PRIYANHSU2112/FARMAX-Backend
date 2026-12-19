import { describe, expect, it } from 'vitest';

import { csvFields, pincodeCentroids } from '../../src/features/deliveryrates/deliveryrates.geo.js';

const HEADER =
  'circlename,regionname,divisionname,officename,pincode,officetype,delivery,district,statename,latitude,longitude';

describe('D-80 PIN centroid import', () => {
  it('splits quoted CSV fields', () => {
    expect(csvFields('a,"b, c","say ""hi""",')).toEqual(['a', 'b, c', 'say "hi"', '']);
  });

  it('averages the offices of a PIN and maps the state name', () => {
    const { rows, skipped } = pincodeCentroids([
      HEADER,
      'AP,Vij,Eluru,Nuzvid S.O,521201,S.O,Delivery,Eluru,ANDHRA PRADESH,16.78,80.84',
      'AP,Vij,Eluru,Agiripalli B.O,521201,B.O,Delivery,Eluru,ANDHRA PRADESH,16.80,80.86',
      '',
    ]);
    expect(skipped).toBe(0);
    expect(rows).toEqual([
      { pinCode: '521201', lat: 16.79, lng: 80.85, district: 'ELURU', stateCode: '37' },
    ]);
  });

  it('drops NA / outside-India coordinates and skips bad PINs', () => {
    const { rows, skipped } = pincodeCentroids([
      HEADER,
      'TS,Hyd,Hyd,X B.O,500001,B.O,Delivery,Hyderabad,TELANGANA,NA,NA',
      'TS,Hyd,Hyd,Y B.O,500001,B.O,Delivery,Hyderabad,TELANGANA,78.47,17.38',
      'TS,Hyd,Hyd,Z B.O,05001,B.O,Delivery,Hyderabad,TELANGANA,17.3,78.4',
    ]);
    expect(skipped).toBe(1);
    expect(rows).toEqual([
      { pinCode: '500001', lat: null, lng: null, district: 'HYDERABAD', stateCode: '36' },
    ]);
  });

  it('refuses a CSV without coordinate columns', () => {
    expect(() => pincodeCentroids(['pincode,district', '521201,Eluru'])).toThrow(/latitude/);
  });
});
