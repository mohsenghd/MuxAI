// Model restriction columns <-> the `string[] | null` shape used by contracts (null = all).
export interface ModelRestriction {
  modelsRestricted: boolean;
  allowedModels: string[];
}

export function toAllowedModels(row: ModelRestriction): string[] | null {
  return row.modelsRestricted ? row.allowedModels : null;
}

export function fromAllowedModels(allowed: string[] | null | undefined): ModelRestriction {
  return allowed === null || allowed === undefined
    ? { modelsRestricted: false, allowedModels: [] }
    : { modelsRestricted: true, allowedModels: [...new Set(allowed)] };
}

/** Every restriction applies at once: a model must be permitted by all of them. */
export function intersectAllowedModels(restrictions: (string[] | null)[]): string[] | null {
  return restrictions.reduce<string[] | null>((acc, list) => {
    if (list === null) return acc;
    if (acc === null) return list;
    const permitted = new Set(list);
    return acc.filter((model) => permitted.has(model));
  }, null);
}
