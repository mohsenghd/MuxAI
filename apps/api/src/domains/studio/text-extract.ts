// Text of an uploaded TXT, Markdown or PDF file, page by page. An empty result is reported by the
// caller (a scanned PDF has no text layer), never indexed silently.
import { extractText, getDocumentProxy } from 'unpdf';
import { decodeText, type DetectedFile } from './file-type.ts';
import { hasRtlText, readPage, type TextRun } from './pdf-rtl.ts';

type PdfDocument = Awaited<ReturnType<typeof getDocumentProxy>>;

/** Pages with right-to-left text are rebuilt from positions; the others are left as extracted. */
async function pdfPages(document: PdfDocument): Promise<string[]> {
  const plain = (await extractText(document, { mergePages: false })).text;
  const pages: string[] = [];
  for (const [index, text] of plain.entries()) {
    const content = await (await document.getPage(index + 1)).getTextContent();
    const runs: TextRun[] = content.items.flatMap((item) =>
      'str' in item
        ? [{ str: item.str, x: item.transform[4] as number, y: item.transform[5] as number, width: item.width, height: item.height }]
        : [],
    );
    pages.push(hasRtlText(runs) ? readPage(runs) : text);
  }
  return pages;
}

/** One entry per PDF page; a single entry for text files. Null when the file cannot be read. */
export async function extractPages(file: DetectedFile, body: Buffer): Promise<string[] | null> {
  let pages: string[];
  if (file.kind === 'text') pages = [decodeText(body) ?? ''];
  else if (file.kind === 'pdf') {
    try {
      // unpdf takes ownership of the array, so it gets a copy.
      const document = await getDocumentProxy(new Uint8Array(body));
      pages = await pdfPages(document);
    } catch {
      return null;
    }
  } else return null;
  return pages.map((page) => page.replaceAll('\u0000', '').trim());
}
