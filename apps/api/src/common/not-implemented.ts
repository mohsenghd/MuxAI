// Placeholder for a port whose owner has not registered the real implementation yet.
// Keeps the dependency graph resolvable for everyone; any call fails loudly.
export function notImplementedPort<T extends object>(name: string): T {
  return new Proxy({} as T, {
    get(_target, property) {
      if (property === 'then' || typeof property === 'symbol') return undefined;
      if (property === 'onModuleInit' || property === 'onModuleDestroy' || property === 'onApplicationBootstrap'
        || property === 'onApplicationShutdown' || property === 'beforeApplicationShutdown') return undefined;
      return () => {
        throw new Error(`${name}.${String(property)} is not implemented yet`);
      };
    },
  });
}
