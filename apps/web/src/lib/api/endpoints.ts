import {
  adminPaymentDtoSchema,
  apiKeyDtoSchema,
  billingOverviewDtoSchema,
  createdApiKeyDtoSchema,
  ledgerTransactionDtoSchema,
  meResponseSchema,
  metaSchema,
  modelDtoSchema,
  paymentDtoSchema,
  usageRecordDtoSchema,
  walletDtoSchema,
  type CreateApiKeyRequest,
  type CreatePaymentRequest,
  type LoginRequest,
  type PaymentStatus,
  type SubmitPaymentRequest,
} from '@muxai/contracts';
import { z } from 'zod';
import { apiData, apiPage } from './client.ts';

const id = encodeURIComponent;
const okSchema = z.object({ ok: z.boolean() });

export const api = {
  meta: () => apiData('/api/meta', metaSchema),
  me: () => apiData('/api/me', meResponseSchema),
  login: (body: LoginRequest) =>
    apiData('/api/auth/login', meResponseSchema, { method: 'POST', body, csrf: false }),
  logout: () => apiData('/api/auth/logout', okSchema, { method: 'POST' }),
  switchWorkspace: (workspaceId: string) =>
    apiData('/api/me/active-workspace', meResponseSchema, { method: 'POST', body: { workspaceId } }),

  apiKeys: () => apiData('/api/workspaces/current/api-keys', z.array(apiKeyDtoSchema)),
  createApiKey: (body: CreateApiKeyRequest) =>
    apiData('/api/workspaces/current/api-keys', createdApiKeyDtoSchema, { method: 'POST', body }),
  revokeApiKey: (keyId: string) =>
    apiData(`/api/workspaces/current/api-keys/${id(keyId)}/revoke`, apiKeyDtoSchema, { method: 'POST' }),
  models: () => apiData('/api/models', z.array(modelDtoSchema)),

  wallet: () => apiData('/api/billing/wallet', walletDtoSchema),
  overview: () => apiData('/api/billing/overview', billingOverviewDtoSchema),
  transactions: (cursor?: string) => apiPage('/api/billing/transactions', ledgerTransactionDtoSchema, { cursor }),
  usage: (cursor?: string, limit?: number) => apiPage('/api/billing/usage', usageRecordDtoSchema, { cursor, limit }),
  payments: (cursor?: string) => apiPage('/api/billing/payments', paymentDtoSchema, { cursor }),
  payment: (paymentId: string) => apiData(`/api/billing/payments/${id(paymentId)}`, paymentDtoSchema),
  createPayment: (body: CreatePaymentRequest) =>
    apiData('/api/billing/payments', paymentDtoSchema, { method: 'POST', body }),
  submitPayment: (paymentId: string, body: SubmitPaymentRequest) =>
    apiData(`/api/billing/payments/${id(paymentId)}/submit`, paymentDtoSchema, { method: 'POST', body }),

  adminPayments: (status?: PaymentStatus, cursor?: string) =>
    apiPage('/api/admin/payments', adminPaymentDtoSchema, { status, cursor }),
  approvePayment: (paymentId: string) =>
    apiData(`/api/admin/payments/${id(paymentId)}/approve`, adminPaymentDtoSchema, { method: 'POST' }),
  rejectPayment: (paymentId: string, reason: string) =>
    apiData(`/api/admin/payments/${id(paymentId)}/reject`, adminPaymentDtoSchema, {
      method: 'POST',
      body: { reason },
    }),
};
