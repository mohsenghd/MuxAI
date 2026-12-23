// The form of a text that is compared, never shown or stored: the same Persian word typed with
// another keyboard (Arabic yeh or kaf, other digits, no half-space) must still match.
export function searchText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[\u064A\u0649]/g, '\u06CC')
    .replace(/\u0643/g, '\u06A9')
    .replace(/[\u200C\u0640]/g, '');
}

const STOP_WORDS = new Set(
  ('the and for are was with what which who how when where does this that from its has have ' +
    'است هست بود چیست کیست کدام چطور چگونه برای این آن را که در از به با هم یک').split(' '),
);

/** The words that carry a question: comparable form, without filler words. */
export function searchWords(text: string): Set<string> {
  const words = searchText(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(words.filter((word) => word.length > 1 && !STOP_WORDS.has(word)));
}

/** Share of the question's words that occur in the passage, 0 to 1. */
export function wordCoverage(question: Set<string>, passage: string): number {
  if (!question.size) return 0;
  const words = searchWords(passage);
  return [...question].filter((word) => words.has(word)).length / question.size;
}
