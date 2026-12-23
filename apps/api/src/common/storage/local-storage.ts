// StoragePort on the local filesystem: <STORAGE_DIR>/<workspaceId>/<area>/<random object id>.
// Objects are never served statically; every read and delete checks the owning workspace.
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Inject, Injectable } from '@nestjs/common';
import { findRepoRoot, type Env } from '@muxai/config';
import {
  AppError,
  type Principal,
  type StorageArea,
  type StorageKey,
  type StoragePort,
  type StoredObject,
  type StoredObjectRef,
} from '@muxai/contracts';
import { ENV } from '../tokens.ts';

const AREAS: ReadonlySet<string> = new Set<StorageArea>(['documents', 'media', 'payments', 'exports']);
const WORKSPACE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const OBJECT_ID = /^[a-f0-9]{32}$/;

/** Keep the last path segment, drop control characters and bound the length. */
export function sanitizeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069"]/g, '').trim();
  return clean.slice(0, 200) || 'file';
}

@Injectable()
export class LocalStorage implements StoragePort {
  private readonly root: string;

  constructor(@Inject(ENV) env: Env) {
    this.root = path.resolve(findRepoRoot(), env.STORAGE_DIR);
  }

  async put(
    key: StorageKey,
    body: Uint8Array | NodeJS.ReadableStream,
    meta: { contentType: string },
  ): Promise<StoredObject> {
    const ref: StoredObjectRef = {
      workspaceId: key.workspaceId,
      area: key.area,
      objectId: randomUUID().replaceAll('-', ''),
    };
    const target = this.pathOf(ref);
    if (!target) throw new Error('invalid storage key');
    const partial = `${target}.part`;
    await mkdir(path.dirname(target), { recursive: true });
    try {
      const source = body instanceof Uint8Array ? Readable.from([body]) : body;
      await pipeline(source, createWriteStream(partial, { flags: 'wx', mode: 0o600 }));
      // @fastify/multipart ends an oversized file stream early and only flags it.
      if ('truncated' in body && body.truncated === true) {
        throw new AppError(413, 'FILE_TOO_LARGE', 'The file exceeds the upload size limit');
      }
      await rename(partial, target);
    } catch (error) {
      await rm(partial, { force: true });
      throw error;
    }
    const { size } = await stat(target);
    return { ...ref, contentType: meta.contentType, size, originalName: sanitizeFileName(key.name) };
  }

  async get(ref: StoredObjectRef, principal: Principal): Promise<NodeJS.ReadableStream> {
    return this.getForWorkspace(ref, principal.workspaceId);
  }

  async getForWorkspace(ref: StoredObjectRef, workspaceId: string): Promise<NodeJS.ReadableStream> {
    const file = this.ownedPath(ref, workspaceId);
    try {
      const handle = await open(file, 'r');
      return handle.createReadStream();
    } catch (error) {
      if (isMissing(error)) throw AppError.notFound();
      throw error;
    }
  }

  async delete(ref: StoredObjectRef, principal: Principal): Promise<void> {
    await rm(this.ownedPath(ref, principal.workspaceId), { force: true });
  }

  /** Remove every object of a workspace in these areas. Only for the deletion of the workspace. */
  async deleteAreas(workspaceId: string, areas: StorageArea[]): Promise<void> {
    if (!WORKSPACE_ID.test(workspaceId)) throw new Error('invalid workspace ID');
    for (const area of areas) {
      if (!AREAS.has(area)) throw new Error('invalid storage area');
      await rm(path.join(this.root, workspaceId, area), { recursive: true, force: true });
    }
  }

  private ownedPath(ref: StoredObjectRef, workspaceId: string): string {
    const file = ref.workspaceId === workspaceId ? this.pathOf(ref) : null;
    if (!file) throw AppError.notFound();
    return file;
  }

  /** Null when any component could escape its directory. */
  private pathOf(ref: StoredObjectRef): string | null {
    if (!WORKSPACE_ID.test(ref.workspaceId) || !AREAS.has(ref.area) || !OBJECT_ID.test(ref.objectId)) {
      return null;
    }
    return path.join(this.root, ref.workspaceId, ref.area, ref.objectId);
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
