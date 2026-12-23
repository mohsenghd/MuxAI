// Splits document text into overlapping passages along paragraph, sentence and word boundaries.
export const CHUNK_CHARS = 1_200;
export const CHUNK_OVERLAP_CHARS = 150;

export interface Passage {
  text: string;
  /** 1-based PDF page; null for text files. */
  page: number | null;
}

/** The last good place to cut at or before `limit`: paragraph, sentence, word, else the limit. */
function cutPoint(text: string, limit: number): number {
  const window = text.slice(0, limit);
  for (const pattern of [/\n\s*\n/g, /[.!?؟۔]\s|\n/g, /\s/g]) {
    let end = 0;
    for (const match of window.matchAll(pattern)) end = match.index + match[0].length;
    if (end > limit / 2) return end;
  }
  return limit;
}

export function chunkPages(pages: string[], paged: boolean): Passage[] {
  const passages: Passage[] = [];
  pages.forEach((page, index) => {
    let rest = page.trim();
    while (rest) {
      const end = rest.length <= CHUNK_CHARS ? rest.length : cutPoint(rest, CHUNK_CHARS);
      const text = rest.slice(0, end).trim();
      if (text) passages.push({ text, page: paged ? index + 1 : null });
      if (end >= rest.length) break;
      rest = rest.slice(end - CHUNK_OVERLAP_CHARS);
    }
  });
  return passages;
}
