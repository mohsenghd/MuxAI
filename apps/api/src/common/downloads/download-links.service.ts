// Signed, short-lived download links for stored objects.
//
// The caller decides whether the person may have the file and then calls `create`. The link names
// one object and one user; redeeming it needs that user's live session, in the same workspace (or
// still being an operator). A copied link is therefore useless to anybody else, and suspension,
// removal and sign-out end access before the link expires.
import { createHmac } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@muxai/config';
import {
  AppError,
  CLOCK,
  STORAGE_PORT,
  type Clock,
  type SessionPrincipal,
  type StoragePort,
  type StoredObjectRef,
} from '@muxai/contracts';
import { constantTimeEqual } from '../security/crypto.ts';
import { purposeKeys } from '../security/key-ring.ts';
import { ENV } from '../tokens.ts';
import type { Disposition, FileResponse } from './send-file.ts';

export const DEFAULT_LINK_SECONDS = 300;
export const MAX_LINK_SECONDS = 900;

export interface DownloadLinkInput {
  ref: StoredObjectRef;
  fileName: string;
  contentType: string;
  disposition?: Disposition;
  /** Default 300, at most 900. */
  ttlSeconds?: number;
  /**
   * `workspace` (default): the object must belong to the principal's active workspace.
   * `operator`: any workspace; only for operator screens.
   */
  scope?: 'workspace' | 'operator';
}

export interface DownloadLink {
  url: string;
  expiresAt: string;
}

interface Claims {
  ref: StoredObjectRef;
  fileName: string;
  contentType: string;
  disposition: Disposition;
  scope: 'workspace' | 'operator';
  userId: string;
  /** Epoch milliseconds. */
  expires: number;
}

@Injectable()
export class DownloadLinks {
  private readonly keys: readonly [Buffer, ...Buffer[]];

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(STORAGE_PORT) private readonly storage: StoragePort,
  ) {
    // A separate key per purpose; the pepper itself signs nothing here.
    this.keys = purposeKeys(env, 'muxai:download-link:v1');
  }

  create(principal: SessionPrincipal, input: DownloadLinkInput): DownloadLink {
    const scope = input.scope ?? 'workspace';
    if (!mayRead(principal, scope, input.ref)) throw AppError.notFound('File not found');
    const ttl = Math.min(Math.max(1, Math.floor(input.ttlSeconds ?? DEFAULT_LINK_SECONDS)), MAX_LINK_SECONDS);
    const expires = this.clock.now().getTime() + ttl * 1000;
    const { workspaceId, area, objectId } = input.ref;
    const claims: Claims = {
      ref: { workspaceId, area, objectId },
      fileName: input.fileName,
      contentType: input.contentType,
      disposition: input.disposition ?? 'attachment',
      scope,
      userId: principal.userId,
      expires,
    };
    const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
    const url = new URL('/api/downloads', this.env.API_PUBLIC_URL);
    // The parameter name `token` is redacted in logs.
    url.searchParams.set('token', `${payload}.${sign(this.keys[0], payload)}`);
    return { url: url.toString(), expiresAt: new Date(expires).toISOString() };
  }

  async open(principal: SessionPrincipal, token: string): Promise<FileResponse> {
    const [payload = '', signature = '', ...rest] = token.split('.');
    if (rest.length > 0 || !this.keys.some((key) => constantTimeEqual(signature, sign(key, payload)))) throw AppError.notFound('File not found');
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Claims;
    if (claims.userId !== principal.userId || !mayRead(principal, claims.scope, claims.ref)) {
      throw AppError.notFound('File not found');
    }
    if (claims.expires <= this.clock.now().getTime()) {
      throw new AppError(410, 'LINK_EXPIRED', 'The download link has expired');
    }
    const body = await this.storage.getForWorkspace(claims.ref, claims.ref.workspaceId);
    return { body, fileName: claims.fileName, contentType: claims.contentType, disposition: claims.disposition };
  }
}

function sign(key: Buffer, payload: string): string {
  return createHmac('sha256', key).update(payload, 'utf8').digest('base64url');
}

function mayRead(principal: SessionPrincipal, scope: Claims['scope'], ref: StoredObjectRef): boolean {
  if (scope === 'operator') return principal.isPlatformOperator;
  return ref.workspaceId !== '' && ref.workspaceId === principal.workspaceId;
}
