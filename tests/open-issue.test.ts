import { expect, it, vi } from 'vitest'
import { openingIndex } from '../src/open-issue'

it('opens from local data without a timer or waiting for a network response', async () => {
  const fallback = vi.fn(async () => 1)
  expect(await openingIndex(new Promise<number>(() => {}), 3, fallback)).toBe(3)
  expect(fallback).not.toHaveBeenCalled()
  expect(await openingIndex(Promise.resolve(5), null, fallback)).toBe(5)
  expect(await openingIndex(Promise.resolve(undefined), null, fallback)).toBe(1)
})
