import { createSocket } from 'node:dgram'

const operations = ['read', 'observe', 'write', 'reboot']

/** UDP 旧端：ASCII 数据报，字段逗号分隔，见《接线》 */
export class UdpDevice {
  constructor(id, host, port, timeoutMs = 1500) {
    this.id = id
    this.host = host
    this.port = port
    this.timeoutMs = timeoutMs
    this.wire = 'udp'
    this._req = 0
  }

  _nextId() {
    this._req = (this._req + 1) & 65535
    return this._req
  }

  async _exchange(operation, tick, values) {
    const socket = createSocket('udp4')
    const requestId = this._nextId()
    try {
      const code = operations.indexOf(operation) + 1
      const payload = [code, requestId, ...(operation === 'read' || operation === 'reboot' ? [] : [tick, ...values])]
      const promise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${this.id} UDP 应答超时`)), this.timeoutMs)
        socket.once('message', packet => {
          clearTimeout(timer)
          const [ok, id, boot, sequence, replyTick, ...replyValues] = packet.toString().trim().split(',').map(Number)
          resolve({
            ok: Boolean(ok), id, boot, sequence, tick: replyTick, values: replyValues,
          })
        })
        socket.on('error', error => {
          clearTimeout(timer)
          reject(error)
        })
      })
      await new Promise((resolve, reject) =>
        socket.send(payload.join(',') + '\n', this.port, this.host, err => err ? reject(err) : resolve()))
      return await promise
    } finally {
      socket.close()
    }
  }

  read() {
    return this._exchange('read')
  }

  observe(tick, values) {
    return this._exchange('observe', tick, values)
  }

  write(tick, values) {
    return this._exchange('write', tick, values)
  }

  reboot() {
    return this._exchange('reboot')
  }
}

/** HTTP 新端：POST /frame，UTF-8 JSON */
export class HttpDevice {
  constructor(id, url, timeoutMs = 1500) {
    this.id = id
    this.url = url
    this.timeoutMs = timeoutMs
    this.wire = 'http'
    this._req = 0
  }

  _nextId() {
    this._req = (this._req + 1) & 65535
    return this._req
  }

  async _exchange(operation, tick, values) {
    const body = { id: this._nextId(), operation }
    if (operation === 'observe' || operation === 'write') {
      body.tick = tick
      body.values = values
    }
    const response = await fetch(this.url + '/frame', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    if (!response.ok) throw new Error(`${this.id} HTTP ${response.status}`)
    return response.json()
  }

  read() {
    return this._exchange('read')
  }

  observe(tick, values) {
    return this._exchange('observe', tick, values)
  }

  write(tick, values) {
    return this._exchange('write', tick, values)
  }

  reboot() {
    return this._exchange('reboot')
  }
}

export function attachClient(device, port) {
  return device.wire === 'udp'
    ? new UdpDevice(device.id, '127.0.0.1', port)
    : new HttpDevice(device.id, `http://127.0.0.1:${port}`)
}
