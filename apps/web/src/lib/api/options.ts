'use client';

import { memberDtoSchema, modelDtoSchema } from '@muxai/contracts';
import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { apiData } from './client.ts';

export function useMembers(workspaceId: string, enabled = true) {
  return useQuery({
    queryKey: ['ws', workspaceId, 'members'],
    queryFn: () => apiData('/api/workspaces/current/members', z.array(memberDtoSchema)),
    enabled,
  });
}

export function useModels(workspaceId: string) {
  return useQuery({
    queryKey: ['ws', workspaceId, 'models'],
    queryFn: () => apiData('/api/models', z.array(modelDtoSchema)),
  });
}
