import assert from 'node:assert/strict'
import { test } from 'node:test'

import { fitWave, phaseDistance, rms, pseudoNoise } from '../src/physics.mjs'
import {
  buildSegments, cleanWithin, incidentFingerprint, fingerprintsAgree, flattenSamples,
} from '../src/segments.mjs'

const band = { period: [4, 5], phaseTolerance: 0.3, height: [9, 14] }

function sineSeries(period, amp, phase = 0, n = 40, dt = 0.5, t0 = 0) {
  const samples = []
  for (let i = 0; i < n; i++) {
    const t = round2(t0 + i * dt)
    samples.push({ t, v: round2(amp * Math.sin((2 * Math.PI / period) * t + phase)) })
  }
  return samples
}

function round2(x) {
  return Math.round(x * 100) / 100
}

test('正弦拟合从实测样值反演真实周期，不依赖设定周期', () => {
  const samples = sineSeries(4.3, 5)
  const fit = fitWave(samples.map(s => s.t), samples.map(s => s.v), [3.6, 5.5])
  assert.ok(fit)
  assert.ok(Math.abs(fit.period - 4.3) < 0.1, `拟合周期 ${fit.period} 偏离 4.3`)
  assert.ok(Math.abs(fit.amplitude - 5) < 0.6)
})

test('相位角距离折到 [0, π]，公差判定不被 2π 跳变误导', () => {
  assert.ok(phaseDistance(0.1, 0.2) < 0.2)
  assert.ok(phaseDistance(6.2, 0.1) < 0.2)
  assert.ok(phaseDistance(0, Math.PI) > 3)
})

test('RMS 能区分无浪噪声与有浪信号', () => {
  const quiet = Array.from({ length: 12 }, (_, i) => pseudoNoise('g', i, 0) * 1.5)
  assert.ok(rms(quiet) < 2)
  const loud = sineSeries(4.5, 6).map(s => s.v)
  assert.ok(rms(loud) > 3)
})

test('入射指纹在同一浪况下两份独立采样给出一致周期与发浪口相位', () => {
  // 同一发浪口相位，两测点因传播延迟不同呈现不同本地相位，反推后应重合
  const travelL = 0.5
  const travelR = 1.9
  const period = 4.5
  const sourcePhase = 0.3
  const omega = 2 * Math.PI / period
  // 本地相位 = 发浪口相位 + 传播延迟对应的相位推进
  const localPhaseL = sourcePhase + omega * travelL
  const localPhaseR = sourcePhase + omega * travelR
  const left = incidentFingerprint(sineSeries(period, 5.2, localPhaseL), band, 0, travelL)
  const right = incidentFingerprint(sineSeries(period, 5.2, localPhaseR), band, 0, travelR)
  const verdict = fingerprintsAgree(left, right, band)
  assert.ok(verdict.ok, verdict.reasons.join('；'))
  assert.ok(verdict.phaseError < 0.1)
})

test('真实周期越出共同浪形范围时拒绝，即便设定周期相同', () => {
  const left = incidentFingerprint(sineSeries(5.4, 5.2), band, 0)
  const right = incidentFingerprint(sineSeries(4.5, 5.2), band, 0)
  const verdict = fingerprintsAgree(left, right, band)
  assert.equal(verdict.ok, false)
  assert.ok(verdict.reasons.some(r => r.includes('共同浪形范围')))
})

test('相位误差超过教员守住的公差时拒绝', () => {
  const left = incidentFingerprint(sineSeries(4.5, 5.2, 0), band, 0)
  const right = incidentFingerprint(sineSeries(4.5, 5.2, 1.2), band, 0)
  const verdict = fingerprintsAgree(left, right, band)
  assert.equal(verdict.ok, false)
  assert.ok(verdict.reasons.some(r => r.includes('相位')))
})

test('断口切段：断口两侧绝不拼接成一段', () => {
  const config = { service: { gaugeRange: 15 } }
  const readings = [
    { ref: 1, boot: 1, gap: false, echo: false, rangeFlag: 1, validCount: 3, samples: mk(1, [2, 3, 2]) },
    { ref: 2, boot: 1, gap: false, echo: false, rangeFlag: 1, validCount: 3, samples: mk(2, [3, 4, 3]) },
    { ref: 3, boot: 2, gap: true, echo: false, rangeFlag: 1, validCount: 3, samples: mk(3, [2, 3, 2]) },
  ]
  const segments = buildSegments('height-new', readings, config)
  assert.equal(segments.length, 2)
  assert.notEqual(segments[0].boot, segments[1].boot)
})

test('高水位截断样点被切出，结论只能引用干净子区间', () => {
  const config = { service: { gaugeRange: 15 } }
  const readings = [
    { ref: 1, boot: 1, gap: false, echo: false, rangeFlag: 1, validCount: 3, samples: mk(1, [4, 5, 4]) },
    { ref: 2, boot: 1, gap: false, echo: false, rangeFlag: 2, validCount: 2,
      samples: [{ t: 1.5, v: 15, clipped: true, echo: false }, { t: 2, v: 15, clipped: true, echo: false },
        { t: 2.5, v: 15, clipped: true, echo: false }] },
    { ref: 4, boot: 1, gap: false, echo: false, rangeFlag: 1, validCount: 3,
      samples: [{ t: 3, v: 4, clipped: false, echo: false }, { t: 3.5, v: 5, clipped: false, echo: false },
        { t: 4, v: 4, clipped: false, echo: false }] },
  ]
  const [segment] = buildSegments('height-new', readings, config)
  assert.ok(segment.clippedRanges.length > 0)
  const clean = flattenSamples(segment)
  assert.ok(clean.every(s => !s.clipped))
  // 量程标志置位的整份读数（1.5/2/2.5）不进干净集
  assert.deepEqual(clean.map(s => s.t).filter(t => t >= 1.5 && t <= 2.5), [])
  assert.ok(clean.every(s => Math.abs(s.v) < 15))
})

test('回波段被切除，不与入射干净段拼接', () => {
  const config = { service: { gaugeRange: 15 } }
  const round = { homeAt: 8, quietAt: 12 }
  const readings = [
    { ref: 6, boot: 1, gap: false, echo: false, rangeFlag: 1, validCount: 3, samples: mk(6, [5, 6, 5]) },
    { ref: 9, boot: 1, gap: false, echo: true, rangeFlag: 1, validCount: 3, samples: mk(9, [4, 3, 4]) },
  ]
  const [segment] = buildSegments('height-old', readings, config, round, 0.5)
  const cleanTimes = flattenSamples(segment).map(s => s.t)
  assert.ok(cleanTimes.every(t => t < 8 + 0.5))
  assert.ok(segment.echoRanges.length > 0)
})

test('cleanWithin 只返回与请求窗相交的干净部分，支持只对部分曲线给结论', () => {
  const config = { service: { gaugeRange: 15 } }
  const readings = [
    { ref: 1, boot: 1, gap: false, echo: false, rangeFlag: 1, validCount: 3, samples: mk(1, [4, 5, 4]) },
    { ref: 2, boot: 1, gap: false, echo: false, rangeFlag: 1, validCount: 3, samples: mk(2, [5, 6, 5]) },
    { ref: 3, boot: 1, gap: false, echo: false, rangeFlag: 1, validCount: 3, samples: mk(3, [4, 5, 4]) },
  ]
  const [segment] = buildSegments('height-new', readings, config)
  const part = cleanWithin(segment, [1, 2.2])
  const times = part.flat().filter((_, i) => i % 2 === 0)
  assert.ok(times.every(t => t >= 1 && t <= 2.2))
})

function mk(ref, values, clipped = false) {
  return values.map((v, i) => ({ t: round2(ref - 1 + i * 0.5), v, clipped: clipped && i < 2, echo: false }))
}
