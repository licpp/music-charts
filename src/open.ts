import type { Sdk } from '@bilimusic/plugin-sdk'

export const start = new WeakMap<Sdk, () => Promise<void>>()
export async function openCharts(sdk: Sdk) {
  const open = start.get(sdk)
  if (!open) throw new Error('榜单尚未就绪')
  await open()
}
