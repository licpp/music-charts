import { expect, it, vi } from 'vitest'
import { openingIndex } from '../src/open-issue'

it('uses the online revision before pinning a view and bounds a slow first open', async () => {
  vi.useFakeTimers()
  try {
    const online = new Promise<number>(resolve => setTimeout(() => resolve(5), 900))
    const first = openingIndex(online)
    await vi.advanceTimersByTimeAsync(850)
    expect(await first).toBeUndefined()
    const second = openingIndex(online)
    await vi.advanceTimersByTimeAsync(50)
    expect(await second).toBe(5)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})
