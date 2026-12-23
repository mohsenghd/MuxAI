// Text of an uploaded TXT, Markdown or PDF file, page by page. An empty result is reported by the
// caller (a scanned PDF has no text layer), never indexed silently.
import { extractText, getDocumentProxy } from 'unpdf';
import { decodeText, type DetectedFile } from './file-type.ts';

/** One entry per PDF page; a single entry for text files. Null when the file cannot be read. */
export async function extractPages(file: DetectedFile, body: Buffer): Promise<string[] | null> {
  let pages: string[];
  if (file.kind === 'text') pages = [decodeText(body) ?? ''];
  else if (file.kind === 'pdf') {
    try {
      // unpdf takes ownership of the array, so it gets a copy.
      const document = await getDocumentProxy(new Uint8Array(body));
      pages = (await extractText(document, { mergePages: false })).text;
    } catch {
      return null;
    }
  } else return null;
  return pages.map((page) => page.replaceAll('\u0000', '').trim());
}
