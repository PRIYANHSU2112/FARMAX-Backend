export interface Gst {
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
}

/** Inter-state sales to an unregistered buyer above this (₹1 lakh) have their own GSTR-1 table. */
const B2CL_PAISE = 10_000_000;

export const gstOf = (g: Gst): number => g.cgstPaise + g.sgstPaise + g.igstPaise;

/** The GST inside an amount that includes it. */
export const taxInside = (paise: number, bps: number): number =>
  paise - Math.round((paise * 10_000) / (10_000 + bps));

/** CGST + SGST inside one state, IGST between two; an unknown GSTIN counts as the same state. */
export const gstSplit = (gst: number, seller: string | null, buyer: string | null): Gst => {
  const half = Math.trunc(gst / 2);
  return seller && buyer && seller.slice(0, 2) !== buyer.slice(0, 2)
    ? { cgstPaise: 0, sgstPaise: 0, igstPaise: gst }
    : { cgstPaise: half, sgstPaise: gst - half, igstPaise: 0 };
};

/** GST on an amount we bill ourselves: CGST and SGST are always the same. */
export const gstOn = (paise: number, bps: number, interState: boolean): Gst => {
  const half = interState ? 0 : Math.round((paise * bps) / 20_000);
  return {
    cgstPaise: half,
    sgstPaise: half,
    igstPaise: interState ? Math.round((paise * bps) / 10_000) : 0,
  };
};

/** GST we owe on our GSTIN; `sign` −1 = taken back. */
export const outputLegs = (
  g: Gst,
  gstin: string,
  sign: 1 | -1 = 1,
): { account: string; cr: number; gstin: string }[] => [
  { account: 'OUTPUT_CGST', cr: sign * g.cgstPaise, gstin },
  { account: 'OUTPUT_SGST', cr: sign * g.sgstPaise, gstin },
  { account: 'OUTPUT_IGST', cr: sign * g.igstPaise, gstin },
];

/** The GSTR-1 table of a document we issue ourselves. Without GST it is a bill of supply (table 8). */
export const gstr1Section = (
  d: Gst & { buyerGstin: string | null; totalPaise: number },
  note = false,
): string => {
  if (gstOf(d) === 0) return 'EXEMPT';
  if (d.buyerGstin !== null) return note ? 'CDNR' : 'B2B';
  if (d.igstPaise === 0 || d.totalPaise <= B2CL_PAISE) return 'B2CS';
  return note ? 'CDNUR' : 'B2CL';
};
