/**
 * India Post PIN → state, from the first three digits. Used when a pin code is not in the
 * `pin_codes` directory (outside the delivery network): the farm still registers, in a
 * territory named after its state (FX-MP-…), and is marked not serviceable.
 * Narrower ranges come first (Goa, Chandigarh, Puducherry…).
 */
const PIN_STATES: readonly (readonly [number, number, string])[] = [
  [110, 110, 'DL'],
  [160, 160, 'CH'],
  [403, 403, 'GA'],
  [396, 396, 'GJ'],
  [682, 682, 'KL'],
  [737, 737, 'SK'],
  [744, 744, 'AN'],
  [790, 792, 'AR'],
  [793, 794, 'ML'],
  [795, 795, 'MN'],
  [796, 796, 'MZ'],
  [797, 798, 'NL'],
  [799, 799, 'TR'],
  [780, 788, 'AS'],
  [121, 136, 'HR'],
  [140, 159, 'PB'],
  [171, 177, 'HP'],
  [194, 194, 'LA'],
  [180, 193, 'JK'],
  [246, 246, 'UP'],
  [244, 244, 'UP'],
  [248, 249, 'UK'],
  [262, 263, 'UK'],
  [201, 285, 'UP'],
  [301, 345, 'RJ'],
  [360, 396, 'GJ'],
  [400, 445, 'MH'],
  [450, 488, 'MP'],
  [490, 497, 'CG'],
  [500, 509, 'TG'],
  [510, 535, 'AP'],
  [560, 591, 'KA'],
  [605, 605, 'PY'],
  [609, 609, 'PY'],
  [600, 643, 'TN'],
  [670, 695, 'KL'],
  [700, 743, 'WB'],
  [751, 770, 'OD'],
  [813, 816, 'JH'],
  [822, 822, 'JH'],
  [825, 835, 'JH'],
  [800, 855, 'BR'],
];

export const STATE_NAMES: Readonly<Record<string, string>> = {
  AN: 'Andaman and Nicobar',
  AP: 'Andhra Pradesh',
  AR: 'Arunachal Pradesh',
  AS: 'Assam',
  BR: 'Bihar',
  CG: 'Chhattisgarh',
  CH: 'Chandigarh',
  DL: 'Delhi',
  GA: 'Goa',
  GJ: 'Gujarat',
  HP: 'Himachal Pradesh',
  HR: 'Haryana',
  JH: 'Jharkhand',
  JK: 'Jammu and Kashmir',
  KA: 'Karnataka',
  KL: 'Kerala',
  LA: 'Ladakh',
  MH: 'Maharashtra',
  ML: 'Meghalaya',
  MN: 'Manipur',
  MP: 'Madhya Pradesh',
  MZ: 'Mizoram',
  NL: 'Nagaland',
  OD: 'Odisha',
  PB: 'Punjab',
  PY: 'Puducherry',
  RJ: 'Rajasthan',
  SK: 'Sikkim',
  TG: 'Telangana',
  TN: 'Tamil Nadu',
  TR: 'Tripura',
  UK: 'Uttarakhand',
  UP: 'Uttar Pradesh',
  WB: 'West Bengal',
};

/** `462022` → `{ code: 'MP', name: 'Madhya Pradesh' }`; null for a range India Post does not use. */
export const stateForPin = (pinCode: string): { code: string; name: string } | null => {
  if (!/^[1-9]\d{5}$/.test(pinCode)) return null;
  const p3 = Number(pinCode.slice(0, 3));
  const code = PIN_STATES.find(([from, to]) => p3 >= from && p3 <= to)?.[2];
  return code === undefined ? null : { code, name: STATE_NAMES[code] ?? code };
};
