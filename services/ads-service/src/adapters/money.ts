/** Money is integer paise in the DB (BigInt columns) and decimal strings in the API. */

/** "18370.00" from 1837000n. */
export const rupees = (paise: bigint | number): string => {
  const p = BigInt(paise);
  const sign = p < 0n ? '-' : '';
  const abs = p < 0n ? -p : p;
  return `${sign}${(abs / 100n).toString()}.${(abs % 100n).toString().padStart(2, '0')}`;
};

/** "18370" / "18370.5" / "18370.50" → 1837050n (validated by Joi's AMOUNT first). */
export const toPaise = (amount: string): bigint => {
  const [whole = '0', frac = ''] = amount.split('.');
  return BigInt(whole) * 100n + BigInt(frac.padEnd(2, '0').slice(0, 2));
};
