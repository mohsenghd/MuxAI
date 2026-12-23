// Every HTTP route of the application with the access class its decorators give it.
import { RequestMethod } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { ACCESS_KEY, type AccessRule } from '../../src/common/auth/decorators.ts';
import type { TestApp } from '../identity/helpers.ts';

export type AccessClass = 'public' | 'api_key' | 'member' | 'account' | 'admin' | 'reseller' | 'operator';

export interface Route {
  /** `METHOD /path/:param` */
  name: string;
  method: string;
  path: string;
  access: AccessClass;
  controller: string;
}

function classify(rule: AccessRule | undefined): AccessClass {
  if (!rule) return 'member'; // PrincipalGuard's default: a session with an active workspace
  if (rule.kind !== 'session') return rule.kind;
  if (rule.operator) return 'operator';
  if (rule.reseller) return 'reseller';
  if (rule.role === 'ADMIN') return 'admin';
  return rule.workspaceOptional ? 'account' : 'member';
}

const paths = (value: unknown): string[] => [value ?? ''].flat() as string[];

export function listRoutes(t: TestApp): Route[] {
  const controllers = new Set(
    [...t.app.get(ModulesContainer).values()].flatMap((m) => [...m.controllers.values()].map((w) => w.metatype)),
  );
  return [...controllers].flatMap((controller) => {
    if (typeof controller !== 'function') return [];
    const prototype = controller.prototype as Record<string, object>;
    return Object.getOwnPropertyNames(prototype).flatMap((key) => {
      const handler = prototype[key] as object;
      const code = Reflect.getMetadata('method', handler) as number | undefined;
      if (key === 'constructor' || code === undefined) return [];
      const method = RequestMethod[code] ?? 'UNKNOWN';
      const rule = (Reflect.getMetadata(ACCESS_KEY, handler) ?? Reflect.getMetadata(ACCESS_KEY, controller)) as
        | AccessRule
        | undefined;
      return paths(Reflect.getMetadata('path', controller)).flatMap((base) =>
        paths(Reflect.getMetadata('path', handler)).map((sub) => {
          const path = `/${[base, sub].flatMap((p) => p.split('/')).filter(Boolean).join('/')}`;
          return { name: `${method} ${path}`, method, path, access: classify(rule), controller: controller.name };
        }),
      );
    });
  });
}
