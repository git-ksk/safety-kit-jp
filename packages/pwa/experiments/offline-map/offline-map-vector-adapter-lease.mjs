// Share the in-process lease and timeout fence across both vector
// storage profiles. This is exact adapter object identity only,
// not a durable lock or a lock shared by wrappers of the same store.
const owners = new WeakMap();

export function acquireOfflineVectorAdapter(store) {
  if (owners.has(store)) {
    throw new Error("adapter is busy or fenced; do not reuse");
  }
  const lease = { fenced: false };
  owners.set(store, lease);
  return lease;
}

export function releaseOfflineVectorAdapter(store, lease) {
  if (!lease.fenced && owners.get(store) === lease) owners.delete(store);
}
