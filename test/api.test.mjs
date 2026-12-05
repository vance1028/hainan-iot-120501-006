import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { test } from 'node:test'

const root = resolve(import.meta.dirname, '..')

async function startOffice() {
  const dir = await mkdtemp(join(tmpdir(), 'flume-office-'))
  const log = join(dir, 'events.log')
  const child = spawn(process.execPath, [
    resolve(root, 'src/index.mjs'), '--port', '0', '--log', log,
  ], { stdio: ['ignore', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout })
  const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(8000) })
  const status = JSON.parse(line)
  lines.close()
  const base = `http://127.0.0.1:${status.port}`
  const post = async (path, body) => {
    const res = await fetch(base + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    })
    return { status: res.status, json: await res.json() }
  }
  return {
    base, post, log, dir,
    async stop(remove = true) {
      child.kill()
      await once(child, 'exit')
      if (remove) await rm(dir, { recursive: true, force: true })
    },
  }
}

test('办理服务 HTTP 接口端到端：登记、发浪、换挡、配对、报告反查', async () => {
  const office = await startOffice()
  try {
    const { post } = office
    const health = await fetch(office.base + '/health').then(r => r.json())
    assert.equal(health.ok, true)

    const modelA = await post('/models', {
      modelId: 'A', instructor: '教员甲', position: 22, damping: 0.3,
      baseline: { at: 0, depth: 43, reading: [10, 12, 10] },
    })
    assert.equal(modelA.status, 200)
    await post('/models', { modelId: 'B', instructor: '教员乙', position: 47, damping: 0.2 })

    const round = await post('/rounds', {
      periodCmdTenths: 45, duration: 8, window: [0, 16],
      options: { periodBias: 0 }, models: ['A', 'B'],
    })
    assert.equal(round.status, 201)
    const roundId = round.json.roundId

    const c1 = await post('/camera/shift', { channel: 1, firstFrame: 10, lastFrame: 40, plateId: 'A' })
    assert.equal(c1.json.range, 'candidate', '换板确认前片段只能候选')
    await post('/camera/shift', { channel: 2, firstFrame: 50, lastFrame: 90, plateId: 'B' })
    await post('/bench/confirm', { id: 'a', modelId: 'A', position: 22 })
    await post('/bench/confirm', { id: 'b', modelId: 'B', position: 47 })

    const settled = await post('/rounds/settle', { roundId })
    assert.equal(settled.json.status, 'closed')
    assert.ok(settled.json.quietAt > settled.json.homeAt, '静默必须晚于回位')

    const pair = await post('/pairs', { id: 'api-pair', pair: ['A', 'B'], wave: 'trial-7' })
    assert.equal(pair.status, 201)
    assert.equal(pair.json.status, 'paired')
    assert.ok(pair.json.phaseError <= 0.3)

    const report = await fetch(`${office.base}/reports/api-pair`).then(r => r.json())
    assert.equal(report.requestId, 'api-pair')
    assert.equal(report.halves.length, 2)

    // 事件日志确实落盘且可重建
    const raw = await readFile(office.log, 'utf8')
    assert.ok(raw.includes('"type":"round-scheduled"'))
    assert.ok(raw.includes('"type":"pair-result"'))

    // 非法请求被拒且不产生半截状态：上一轮仍在运行时不得并发开新轮
    await post('/rounds', {
      periodCmdTenths: 45, duration: 6, options: { periodBias: 0 }, models: ['A', 'B'],
    })
    const conflict = await post('/rounds', {
      periodCmdTenths: 45, duration: 6, options: { periodBias: 0 }, models: ['A', 'B'],
    })
    assert.equal(conflict.status, 400)
  } finally {
    await office.stop()
  }
})

test('事件日志重放：服务重启后状态可由日志重建', async () => {
  const office = await startOffice()
  let log
  try {
    const { post } = office
    log = office.log
    await post('/models', { modelId: 'A', instructor: '教员甲', position: 22, damping: 0.3 })
    const round = await post('/rounds', {
      periodCmdTenths: 45, duration: 6, options: { periodBias: 0 }, models: ['A'],
    })
    await post('/rounds/settle', { roundId: round.json.roundId })
  } finally {
    await office.stop(false) // 保留日志供重放
  }
  const child = spawn(process.execPath, [
    resolve(root, 'src/index.mjs'), '--port', '0', '--log', log,
  ], { stdio: ['ignore', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout })
  try {
    const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(8000) })
    const base = `http://127.0.0.1:${JSON.parse(line).port}`
    const state = await fetch(base + '/state', { method: 'POST' }).then(r => r.json())
    assert.ok(state.models.A)
    assert.ok(state.roundOrder.length >= 1)
    assert.equal(state.clock > 0, true)
  } finally {
    lines.close()
    child.kill()
    await once(child, 'exit')
    await rm(office.dir, { recursive: true, force: true })
  }
})
