// Parser of the Studio stream (`event:` / `data:` frames separated by a blank line).
import type { StudioStreamEvent } from '@muxai/contracts';

export function createSseParser(onEvent: (event: StudioStreamEvent) => void): (chunk: string) => void {
  let buffer = '';
  return (chunk) => {
    buffer += chunk;
    for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const data = frame
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => line.slice(6))
        .join('\n');
      if (data) onEvent(JSON.parse(data) as StudioStreamEvent);
    }
  };
}
