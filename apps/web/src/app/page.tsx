// Scaffold only: proves the shared contracts import into the web app (gate G1).
import { formatNanoUsd, NANO_PER_USD } from '@muxai/contracts';

export default function Home() {
  return (
    <main className="p-8">
      <h1 className="text-xl font-semibold">MuxAI</h1>
      <p dir="ltr">{formatNanoUsd(10n * NANO_PER_USD)}</p>
    </main>
  );
}
