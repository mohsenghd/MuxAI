// Error envelopes for surfaces that do not speak the `/api` envelope. A domain registers a
// renderer for its URL space, normally in its module's `onModuleInit`; the global exception
// filter consults the registry first. This covers errors raised before a controller is matched
// (malformed JSON, oversized body, unknown path), which controller-bound filters never see.
import type { FastifyReply } from 'fastify';

/**
 * Must send exactly one response. `exception` is whatever was thrown; malformed input and unknown
 * paths arrive as Nest HttpException with status 400, 404, 413 or 415.
 */
export type ErrorRenderer = (reply: FastifyReply, exception: unknown) => void;

const renderers: { pathTest: RegExp; render: ErrorRenderer }[] = [];

/**
 * `pathTest` is matched against the URL path without the query string. The first registered match
 * wins; registering the same pattern again replaces it, so repeated app boots in one process are
 * harmless.
 */
export function registerErrorRenderer(pathTest: RegExp, render: ErrorRenderer): void {
  if (pathTest.global || pathTest.sticky) throw new Error('pathTest must not be global or sticky');
  const existing = renderers.find((r) => String(r.pathTest) === String(pathTest));
  if (existing) existing.render = render;
  else renderers.push({ pathTest, render });
}

export function findErrorRenderer(url: string): ErrorRenderer | undefined {
  const path = url.split('?', 1)[0] ?? url;
  return renderers.find((r) => r.pathTest.test(path))?.render;
}
