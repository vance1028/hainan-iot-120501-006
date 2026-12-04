import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { test } from 'node:test'

const read = async name => JSON.parse(await readFile(new URL('../data/' + name, import.meta.url), 'utf8'))
const { devices } = await read('venue.json')
const { observations, requests } = await read('shift.json')

async function udp(port, message) {
  const client = createSocket('udp4')
  try {
    const reply = once(client, 'message', { signal: AbortSignal.timeout(2000) })
    client.send(message, port, '127.0.0.1')
    const [data] = await reply
    const [ok, id, boot, sequence, tick, ...values] = data.toString().trim().split(',').map(Number)
    return { ok: Boolean(ok), id, boot, sequence, tick, values }
  } finally {
    client.close()
  }
}

async function http(port, body) {
  const response = await fetch('http://127.0.0.1:' + port + '/frame', {
    method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(2000),
  })
  assert.equal(response.status, 200)
  return response.json()
}

test('带接收时间的场务来件可以与设备表核对', () => {
  const inventory = new Map(devices.map(device => [device.id, device]))
  const samples = new Map()
  for (const row of observations) {
    const device = inventory.get(row.device)
    assert.ok(device)
    assert.ok(row.arrival >= row.reference)
    assert.equal(row.values.length, device.width)
    const key = [row.device, row.boot, row.sequence].join('/')
    if (samples.has(key)) assert.deepEqual(row.values, samples.get(key))
    samples.set(key, row.values)
  }
  assert.ok(observations.some(row => row.gateway === 'aux'))
  assert.equal(new Set(requests.map(row => row.id)).size, requests.length)
})

for (const device of devices) {
  test(`${device.id} 可以单独启动，并以现场协议读写及复位`, { timeout: 7000 }, async () => {
    const child = spawn(process.execPath, ['bench/device.mjs', device.id, '0'], {
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    const lines = createInterface({ input: child.stdout })
    try {
      const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(3000) })
      const status = JSON.parse(line)
      assert.equal(status.device, device.id)
      assert.equal(status.wire, device.wire)
      const operations = ['read', 'observe', 'write', 'reboot']
      const send = (operation, id, tick, values = []) => device.wire === 'udp'
        ? udp(status.port, [operations.indexOf(operation) + 1, id, tick ?? 0, ...values].join(','))
        : http(status.port, { id, operation, tick, values })
      const first = await send('read', 1)
      assert.equal(first.sequence, 0)
      assert.deepEqual(first.values, device.idle)
      const made = device.idle.map((value, i) => i === 0 ? 5 : value)
      const sample = await send('observe', 2, 65535, made)
      assert.equal(sample.tick, 65535)
      assert.equal(sample.sequence, 1)
      const later = await send('write', 3, 0, device.idle)
      assert.equal(later.ok, device.writable)
      const readAgain = await send('read', 4)
      assert.deepEqual(readAgain.values, device.writable ? device.idle : made)
      assert.equal(readAgain.sequence, device.writable ? 2 : 1)
      const restart = await send('reboot', 5)
      assert.deepEqual(restart.values, device.idle)
      assert.equal(restart.boot, 2)
      assert.equal(restart.sequence, 0)
    } finally {
      lines.close()
      if (child.exitCode === null) {
        const stopped = once(child, 'exit')
        child.kill()
        await stopped
      }
    }
  })
}
