'use client';

import { Toaster, TooltipProvider } from '@muxai/ui';
import { QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Direction } from 'radix-ui';
import { useState, type ReactNode } from 'react';
import { ApiError } from '@/lib/api/client';
import { ME_KEY } from '@/lib/api/queries';
import { ConsoleQueryClient } from '@/lib/query-client';
import { StepUpDialog } from './step-up-dialog.tsx';

export function Providers({ dir, children }: { dir: 'rtl' | 'ltr'; children: ReactNode }) {
  const [client] = useState(() => {
    const queryClient: QueryClient = new ConsoleQueryClient({
      // An expired session on any query sends the user back through the sign-in gate.
      queryCache: new QueryCache({
        onError: (error, query) => {
          if (error instanceof ApiError && error.status === 401 && query.queryKey[0] !== ME_KEY[0]) {
            void queryClient.resetQueries({ queryKey: ME_KEY });
          }
        },
      }),
      defaultOptions: {
        queries: {
          staleTime: 15_000,
          retry: (count, error) => !(error instanceof ApiError && error.status < 500 && error.status > 0) && count < 2,
        },
      },
    });
    return queryClient;
  });

  return (
    <QueryClientProvider client={client}>
      <Direction.Provider dir={dir}>
        <TooltipProvider delayDuration={200}>
          {children}
          <StepUpDialog />
          <Toaster dir={dir} />
        </TooltipProvider>
      </Direction.Provider>
    </QueryClientProvider>
  );
}
