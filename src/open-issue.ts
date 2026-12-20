// Keep first paint bounded. The feed owns the pending request and will cache
// a later result for the next opening without changing an active list.
export async function openingIndex<T>(indexed: Promise<T | undefined>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([indexed, new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), 850)
    })])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
