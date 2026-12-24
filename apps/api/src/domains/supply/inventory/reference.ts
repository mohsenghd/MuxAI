// When two references of a seller account are the same one, however they were typed or pasted. The
// text is stored as entered; only comparisons use this form.

// Whitespace is no format character here, except U+FEFF, which is both.
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800]|(?!\s)\p{Cc}/gu;

/** Empty = no reference. Upper case first, so that letters with several lower forms are one. */
export const normalizeReference = (reference: string): string =>
  reference
    .normalize('NFKC')
    .replace(INVISIBLE, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase()
    .toLowerCase()
    .normalize('NFKC');

export const isReference = (reference: string | null): reference is string =>
  reference !== null && normalizeReference(reference) !== '';

/**
 * Where a reference means one account: at the supplier of the agreement and at the seller that issued
 * the account, which may stand behind several supplier records. The seller is that of the profile;
 * without a profile it is not known.
 */
export const referenceScopes = (supplierId: string, seller: string | null): string[] => [
  `supplier:${supplierId}`,
  ...(seller === null ? [] : [`seller:${normalizeReference(seller)}`]),
];
