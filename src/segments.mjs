import { fitWave, phaseDistance, rms } from './physics.mjs'

/**
 * 把设备读数流整理成不可变段，并标出干净子区间。
 * 规则：
 *  - 断口（重启、序号不连续、旧盒计数跳变）必须切段，断口两侧绝不拼接；
 *  - 高水位截断的样点单独标 clipped，结论只能引用不含截断点的子区间；
 *  - 回波段（推板已回位、槽未静默）标 echo，不得充当新一轮的干净证据；
 *  - 有效连续段以新盒 validCount / 旧盒连续计数为准。
 */
export function buildSegments(deviceId, readings, config, round = null, travel = 0) {
  const segments = []
  let current = null
  for (const record of readings) {
    const flagged = flagSamples(record, config, round, travel)
    if (!current || record.gap) {
      if (current) segments.push(current)
      current = {
        id: `${deviceId}-${segments.length + 1}`,
        device: deviceId,
        boot: record.boot,
        startRef: record.ref,
        endRef: record.ref,
        records: [],
        clippedRanges: [],
        echoRanges: [],
      }
    }
    current.records.push(flagged)
    current.endRef = record.ref
    const span = [flagged.samples[0].t, flagged.samples[flagged.samples.length - 1].t]
    if (flagged.clipped) current.clippedRanges.push(span)
    if (flagged.samples.some(s => s.echo)) current.echoRanges.push(span)
  }
  if (current) segments.push(current)
  for (const segment of segments) {
    segment.cleanRanges = cleanRanges(segment)
  }
  return segments
}

function flagSamples(record, config, round, travel = 0) {
  const limit = config.service.gaugeRange
  const samples = record.samples.map(sample => {
    // 回波在停板后从远端返回，到达该测点还需传播延迟；边界以轮次回位/静默为准
    const echoArrival = round?.homeAt === null || round?.homeAt === undefined
      ? null : round.homeAt + travel
    const inEcho = Boolean(echoArrival !== null && sample.t >= echoArrival &&
      (round.quietAt === null || sample.t < round.quietAt))
    let clipped = Math.abs(sample.v) >= limit
    // 新盒自带量程标志与有效个数；标志位非 1 或该份不足 3 样即判截断/不完整
    if (record.rangeFlag !== undefined && record.rangeFlag !== 1) clipped = true
    return { ...sample, clipped, echo: inEcho || sample.echo, roundId: record.roundId }
  })
  if (record.validCount !== undefined && record.validCount < samples.length) {
    for (let i = record.validCount; i < samples.length; i++) samples[i].clipped = true
  }
  return { ...record, samples, clipped: samples.some(s => s.clipped) }
}

export function cleanRanges(segment) {
  const ranges = []
  let start = null
  let end = null
  for (const record of segment.records) {
    for (const sample of record.samples) {
      const clean = !sample.clipped && !sample.echo
      if (clean) {
        if (start === null) {
          start = sample.t
          end = sample.t
        } else {
          end = sample.t
        }
      } else if (start !== null) {
        ranges.push([start, end])
        start = null
        end = null
      }
    }
  }
  if (start !== null) ranges.push([start, end])
  return ranges
}

/** 段在给定窗内的干净子区间（窗与各 cleanRange 求交） */
export function cleanWithin(segment, window) {
  const out = []
  for (const range of segment.cleanRanges) {
    const lo = Math.max(range[0], window[0])
    const hi = Math.min(range[1], window[1])
    if (hi - lo >= 0) out.push([lo, hi])
  }
  return out
}

export function flattenSamples(segment, ranges = segment.cleanRanges) {
  const inRange = t => ranges.some(([lo, hi]) => t >= lo && t <= hi)
  const seen = new Set()
  return segment.records
    .flatMap(r => r.samples)
    .filter(s => !s.clipped && !s.echo && inRange(s.t))
    .filter(s => {
      if (seen.has(s.t)) return false // 读数边界可能共样，保留首份
      seen.add(s.t)
      return true
    })
    .sort((a, b) => a.t - b.t)
}

/**
 * 由实测样点反演入射指纹。设定周期不可信——真实周期、相位、波高都从样值拟合得到。
 * phaseOrigin 为相位归算原点：配对时传轮次启动时刻，相位折到该原点；
 * 不同轮次因此可以在“距发浪口的同一相对相位”上比较。
 */
export function incidentFingerprint(samples, band, phaseOrigin, travel = 0) {
  if (samples.length < 6) return null
  const times = samples.map(s => s.t)
  const values = samples.map(s => s.v)
  const fit = fitWave(times, values, [band.period[0] * 0.9, band.period[1] * 1.1])
  if (!fit) return null
  const phaseAtOrigin = ((fit.phase - fit.omega * phaseOrigin) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI)
  // 反推到发浪口的相位：本地相位扣除波从推板到测点的传播延迟
  const paddlePhase = ((phaseAtOrigin - fit.omega * travel) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI)
  return {
    period: fit.period,
    phase: phaseAtOrigin,
    paddlePhase,
    travel,
    omega: fit.omega,
    waveHeight: 2 * fit.amplitude,
    residual: fit.residual,
    sampleCount: samples.length,
    span: [times[0], times[times.length - 1]],
  }
}

/** 课程共同浪形范围 + 教员相位公差的硬核对 */
export function fingerprintsAgree(left, right, band) {
  if (!left || !right) return { ok: false, reasons: ['证据不足，无法反演入射指纹'] }
  const reasons = []
  if (left.period < band.period[0] || left.period > band.period[1]) {
    reasons.push(`真实周期 ${left.period.toFixed(2)}s 超出共同浪形范围 [${band.period}]`)
  }
  if (right.period < band.period[0] || right.period > band.period[1]) {
    reasons.push(`真实周期 ${right.period.toFixed(2)}s 超出共同浪形范围 [${band.period}]`)
  }
  if (Math.abs(left.period - right.period) > band.phaseTolerance) {
    reasons.push(`两份观测周期差 ${Math.abs(left.period - right.period).toFixed(2)}s 超过相位公差`)
  }
  for (const side of [left, right]) {
    if (side.waveHeight < band.height[0] || side.waveHeight > band.height[1]) {
      reasons.push(`实测波高 ${side.waveHeight.toFixed(1)}cm 超出共同浪形范围 [${band.height}]`)
    }
  }
  if (Math.abs(left.waveHeight - right.waveHeight) > 2) {
    reasons.push('两份入射波高差超过 2cm，不属同一入射条件')
  }
  const phaseError = phaseDistance(left.paddlePhase ?? left.phase, right.paddlePhase ?? right.phase)
  if (phaseError > band.phaseTolerance) {
    reasons.push(`发浪口相位误差 ${phaseError.toFixed(2)}rad 超过教员守住的 ${band.phaseTolerance}rad`)
  }
  return { ok: reasons.length === 0, reasons, phaseError }
}

/** 读数级 RMS，供静默判定与回波能量检测 */
export function readingRms(record) {
  return rms(record.samples.map(s => s.v))
}
