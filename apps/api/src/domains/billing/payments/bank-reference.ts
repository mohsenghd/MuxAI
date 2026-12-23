// "One reference per payer" only works if equal references compare equal: Persian and Arabic
// digits become Latin, separators and case are dropped.
export function normalizeBankReference(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/[\u06F0-\u06F9]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0x06f0 + 0x30))
    .replace(/[\u0660-\u0669]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0x0660 + 0x30))
    .replace(/[\s\-_/.\u200B-\u200F]/g, '')
    .toUpperCase();
}
