// Right-to-left lines of a PDF, rebuilt from glyph positions. Producers such as Chrome and Edge
// write Persian in visual order, split at every non-joining letter and as presentation forms; the
// plain text extraction of such a page is scrambled and cannot be searched or cited.

export interface TextRun {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

const RTL_LETTER = /(?=\p{L})[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/u;
const LETTER_OR_DIGIT = /[\p{L}\p{Nd}]/u;
const PRESENTATION_FORMS = /[\uFB50-\uFDFF\uFE70-\uFEFC]+/g;

export const hasRtlText = (runs: TextRun[]): boolean => runs.some((run) => RTL_LETTER.test(run.str));

const leftToRight = (run: TextRun): boolean => !RTL_LETTER.test(run.str) && LETTER_OR_DIGIT.test(run.str);

/** One line in reading order. A line without RTL letters is read left to right. */
function readLine(runs: TextRun[]): string {
  const rtl = hasRtlText(runs);
  const ordered = [...runs].sort((a, b) => (rtl ? b.x - a.x : a.x - b.x));
  if (rtl) {
    // Latin words and numbers inside an RTL line still read left to right.
    for (let i = 0; i < ordered.length; i += 1) {
      if (!leftToRight(ordered[i]!)) continue;
      let end = i;
      for (let j = i + 1; j < ordered.length && !RTL_LETTER.test(ordered[j]!.str); j += 1) {
        if (leftToRight(ordered[j]!)) end = j;
      }
      ordered.splice(i, end - i + 1, ...ordered.slice(i, end + 1).reverse());
      i = end;
    }
  }
  let line = '';
  let previous: TextRun | undefined;
  for (const run of ordered) {
    if (previous) {
      const gap = rtl && !leftToRight(run) ? previous.x - (run.x + run.width) : run.x - (previous.x + previous.width);
      // Words that are apart on the page but have no space character between them.
      if (gap > run.height * 0.25 && !/\s$/.test(line) && !/^\s/.test(run.str)) line += ' ';
    }
    line += run.str;
    previous = run;
  }
  return line.replace(PRESENTATION_FORMS, (forms) => forms.normalize('NFKC')).replace(/\s+/g, ' ').trim();
}

/** Lines keep the order in which the file draws them; runs within 2 units share a line. */
export function readPage(runs: TextRun[]): string {
  const lines: TextRun[][] = [];
  for (const run of runs) {
    if (!run.str) continue;
    const line = lines.find((l) => Math.abs(l[0]!.y - run.y) <= 2);
    if (line) line.push(run);
    else lines.push([run]);
  }
  return lines.map(readLine).filter(Boolean).join('\n');
}
