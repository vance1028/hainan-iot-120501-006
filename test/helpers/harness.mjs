import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadConfig } from '../../src/config.mjs'
import { attachClient } from '../../src/clients.mjs'
import { FlumeService } from '../../src/service.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

export async function spawnDevices(site = resolve(root, 'data/venue.json')) {
  const siteConfig = await loadConfig(site)
  const children = []
  const ports = {}
  for (const device of siteConfig.site.devices) {
    const child = spawn(process.execPath, [resolve(root, 'bench/device.mjs'), device.id, '0', site], {
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    const lines = createInterface({ input: child.stdout })
    const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(3000) })
    lines.close()
    const status = JSON.parse(line)
    ports[device.id] = status.port
    children.push(child)
  }
  return { children, ports }
}

export async function makeHarness({ log, site } = {}) {
  const sitePath = site ?? resolve(root, 'data/venue.json')
  const logPath = log ?? resolve(root, `data/test-${process.pid}-${Math.random().toString(36).slice(2)}.log`)
  const config = await loadConfig(sitePath)
  const { children, ports } = await spawnDevices(sitePath)
  const clients = Object.fromEntries(config.site.devices.map(device =>
    [device.id, attachClient(device, ports[device.id])]))
  const service = new FlumeService(config, clients, logPath)
  await service.init()

  return {
    service,
    config,
    clients,
    logPath,
    async tick(n = 1) {
      for (let i = 0; i < n; i++) await service.tick()
      return service.state.clock
    },
    async registerBaseline() {
      // 先入水的模型 A 为第一位教员保留真实初始读数
      await service.registerModel({
        modelId: 'A', instructor: '教员甲', position: 22, damping: 0.3,
        baseline: { at: service.state.clock, depth: 43, reading: [10, 12, 10], source: '初始读数' },
      })
      await service.registerModel({
        modelId: 'B', instructor: '教员乙', position: 47, damping: 0.2,
      })
    },
    async runRound({ periodCmdTenths = 45, duration = 6, window = null, models = null, options = {} } = {}) {
      const { roundId } = await service.startRound({ periodCmdTenths, duration, window, models, options })
      await service.settleRound(roundId)
      return service.state.rounds[roundId]
    },
    async close() {
      for (const child of children) child.kill()
      await rm(logPath, { force: true })
    },
  }
}
