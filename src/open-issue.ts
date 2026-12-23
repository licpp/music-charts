// Pin the best local revision immediately. The feed owns the refresh and
// exposes the newer index through stored() on the next navigation.
export async function openingIndex<T>(indexed: Promise<T | undefined>, local: T | null, fallback: () => Promise<T | null>) {
  const refreshed = indexed.then(value => value ?? fallback())
  if (local == null) return refreshed
  void refreshed.catch(() => undefined)
  return local
}
