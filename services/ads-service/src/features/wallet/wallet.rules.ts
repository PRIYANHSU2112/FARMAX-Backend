/**
 * D-84: GST that is due at the top-up (rate card `gstOnTopUp`). The wallet cash stays what the vendor
 * paid in; `taxPaidPaise` is the part of it that is GST already paid, so a booking paid from the wallet
 * is not taxed a second time.
 * shortcut: one 18 % rate, and the tax kind of the document it is used on (CGST + SGST or IGST); a new
 * rate, or an advertiser that moves state with money in the wallet, needs a kind per top-up.
 */
const min = (a: bigint, b: bigint) => (a < b ? a : b);

/** GST inside an amount that includes it, as two equal halves (paise). */
export const taxInside = (paise: bigint): bigint => 2n * ((paise * 18n + 118n) / 236n);

/**
 * The GST already paid that leaves the wallet with `amountPaise`: the GST of the document first. What
 * stays is never more than the GST inside the cash that is left, so rounding strands nothing.
 */
export const taxTaken = (
  wallet: { cashPaise: bigint; taxPaidPaise: bigint },
  amountPaise: bigint,
  gstPaise: bigint,
): bigint => {
  const paid = wallet.taxPaidPaise;
  return paid - min(paid - min(gstPaise, paid), taxInside(wallet.cashPaise - amountPaise));
};
