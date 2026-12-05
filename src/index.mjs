import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readFile } from 'node:fs/promises'

import { loadConfig } from './config.mjs'
import { attachClient } from './clients.mjs'
import { FlumeService } from './service.mjs'
import { startApi } from './api.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')

function parseArgs(argv) {
  const args = { port: 7400, site: resolve(root, 'data/venue.json'), log: resolve(root, 'data/events.log'), attach: null }
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--port') args.port = Number(argv[++i])
    else if (token === '--site') args.site = resolve(argv[++i])
    else if (token === '--log') args.log = resolve(argv[++i])
    else if (token === '--attach') args.attach = resolve(argv[++i])
  }
  return args
}

/** 拉起一台本地设备进程，回读其实际监听端口 */
async function spawnDevice(site, deviceId) {
  const child = spawn(process.execPath, [resolve(root, 'bench/device.mjs'), deviceId, '0', site], {
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const lines = createInterface({ input: child.stdout })
  const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(3000) })
  lines.close()
  const status = JSON.parse(line)
  return { deviceId, port: status.port, child }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const config = await loadConfig(args.site, resolve(root, 'data/service.json'))
  let portMap = {}
  let children = []
  if (args.attach) {
    portMap = JSON.parse(await readFile(args.attach, 'utf8'))
  } else {
    for (const device of config.site.devices) {
      const spawned = await spawnDevice(args.site, device.id)
      portMap[device.id] = spawned.port
      children.push(spawned.child)
    }
  }
  const clients = Object.fromEntries(config.site.devices.map(device =>
    [device.id, attachClient(device, portMap[device.id])]))
  const service = new FlumeService(config, clients, args.log)
  await service.init()
  const api = await startApi(service, args.port)

  const shutdown = () => {
    api.close(async () => {
      await service.store.close().catch(() => {})
      for (const child of children) child.kill()
      process.exit(0)
    })
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  console.log(JSON.stringify({
    service: 'wave-flume-office',
    port: api.address().port,
    devices: portMap,
    log: args.log,
  }))
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => {
    console.error(error)
    process.exit(1)
  })
}

export { spawnDevice, parseArgs }
