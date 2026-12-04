import { createSocket } from 'node:dgram'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const wireOperations = ['read', 'observe', 'write', 'reboot']
const isCounter = value => Number.isInteger(value) && value >= 0 && value <= 65535

function register(device) {
  let tick = device.clock.offset
  let sequence = 0
  let boot = 1
  let values = [...device.idle]

  return function processFrame(message) {
    const { id, operation } = message ?? {}
    let ok = isCounter(id) && wireOperations.includes(operation)
    if (ok && operation === 'reboot') {
      boot = (boot + 1) & 65535
      sequence = 0
      tick = 0
      values = [...device.idle]
    } else if (ok && (operation === 'observe' || operation === 'write')) {
      const samples = message.values
      ok = (operation !== 'write' || device.writable) && isCounter(message.tick) &&
        Array.isArray(samples) && samples.length === device.width &&
        samples.every(value => Number.isInteger(value) && value >= -32768 && value <= 65535)
      if (ok) {
        tick = message.tick
        sequence = (sequence + 1) & 65535
        values = [...samples]
      }
    }
    return { ok, id: isCounter(id) ? id : 0, device: device.id, boot, sequence, tick, values }
  }
}

function armUdp(handler) {
  const socket = createSocket('udp4')
  socket.on('message', (packet, peer) => {
    const raw = packet.toString('ascii').trim()
    let request = {}
    if (packet.length < 512 && /^\d+(?:,-?\d+){1,12}$/.test(raw)) {
      const [code, id, tick, ...values] = raw.split(',').map(Number)
      request = { id, operation: wireOperations[code - 1], tick, values }
    }
    const result = handler(request)
    socket.send([Number(result.ok), result.id, result.boot, result.sequence, result.tick,
      ...result.values].join(',') + '\n', peer.port, peer.address)
  })
  return socket
}

function armHttp(handler) {
  return createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    if (req.method !== 'POST' || req.url !== '/frame') {
      res.writeHead(404).end('{}')
      return
    }
    let input = ''
    for await (const data of req) {
      input += data.toString('utf8')
      if (input.length > 4096) {
        res.writeHead(413).end('{}')
        return
      }
    }
    let message
    try {
      message = JSON.parse(input)
    } catch {
      message = null
    }
    res.end(JSON.stringify(handler(message)))
  })
}

export function startDevice(device, port = 0) {
  const handler = register(device)
  const bindUdp = device.wire === 'udp'
  const server = bindUdp ? armUdp(handler) : armHttp(handler)
  const listen = bindUdp ? server.bind.bind(server) : server.listen.bind(server)
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    listen(port, '127.0.0.1', () => resolve(server))
  })
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [id, port = '0', site = 'data/venue.json'] = process.argv.slice(2)
  const { devices } = JSON.parse(await readFile(site, 'utf8'))
  const device = devices.find(candidate => candidate.id === id)
  if (!device) throw new Error('本站台架没有对应的设备编号')
  const server = await startDevice(device, Number(port))
  console.log(JSON.stringify({ device: device.id, wire: device.wire, port: server.address().port }))
}
