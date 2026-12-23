export interface GroupLink {
  id: string;
  parentGroupId: string | null;
}

/** Nearest group first, then its ancestors. Bounded, also if a cycle ever got into the data. */
export function chainOf<T extends GroupLink>(groups: Map<string, T>, id: string | null): T[] {
  const chain: T[] = [];
  for (let at = id; at !== null && chain.length < groups.size;) {
    const group = groups.get(at);
    if (!group) break;
    chain.push(group);
    at = group.parentGroupId;
  }
  return chain;
}
