/**
 * 无第三方依赖的小样数字信号工具：
 * 正弦拟合反演真实浪形，RMS 判静默，相位比对守相位公差。
 */

/** 确定性伪噪声（旧盒无浪也有噪声），同一参考时刻可复现 */
export function pseudoNoise(seed, tick, index) {
  let h = 2166136261
  const text = `${seed}|${tick}|${index}`
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return ((h % 2001) / 1000 - 1) // [-1,1)
}

/** 均方根 */
export function rms(samples) {
  if (!samples.length) return 0
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length
  const variance = samples.reduce((a, b) => a + (b - mean) ** 2, 0) / samples.length
  return Math.sqrt(variance)
}

/**
 * 对 y = c + a*sin(ωt) + b*cos(ωt) 做给定角频率下的最小二乘拟合。
 * 返回 RMS 残差，用于在候选周期网格上搜索最贴近实测的真实周期。
 */
export function fitAtFrequency(times, values, omega) {
  let st = 0, ct = 0, stct = 0, s2t = 0, c2t = 0
  let sy = 0, syt = 0, syc = 0
  const n = times.length
  for (let i = 0; i < n; i++) {
    const s = Math.sin(omega * times[i])
    const c = Math.cos(omega * times[i])
    st += s; ct += c; stct += s * c; s2t += s * s; c2t += c * c
    sy += values[i]; syt += values[i] * s; syc += values[i] * c
  }
  // 正规方程（3x3，用含均值的简化高斯消元）
  const A = [[n, st, ct], [st, s2t, stct], [ct, stct, c2t]]
  const b = [sy, syt, syc]
  const x = gaussian(A, b)
  if (!x) return null
  const [mean, a, bcoef] = x
  let residual = 0
  for (let i = 0; i < n; i++) {
    const estimate = mean + a * Math.sin(omega * times[i]) + bcoef * Math.cos(omega * times[i])
    residual += (values[i] - estimate) ** 2
  }
  const amplitude = Math.hypot(a, bcoef)
  const phase = Math.atan2(bcoef, a) // y = mean + amp*cos(ωt - phase)
  return { omega, period: (2 * Math.PI) / omega, mean, amplitude, phase, residual: Math.sqrt(residual / n) }
}

function gaussian(A, b) {
  const n = b.length
  const m = A.map((row, i) => [...row, b[i]])
  for (let col = 0; col < n; col++) {
    let pivot = col
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r
    }
    if (Math.abs(m[pivot][col]) < 1e-9) return null
    ;[m[col], m[pivot]] = [m[pivot], m[col]]
    for (let r = 0; r < n; r++) {
      if (r === col) continue
      const factor = m[r][col] / m[col][col]
      for (let k = col; k <= n; k++) m[r][k] -= factor * m[col][k]
    }
  }
  return m.map((row, i) => row[n] / m[i][i])
}

/** 在周期搜索带内寻找残差最小的真实周期与相位 */
export function fitWave(times, values, band) {
  let best = null
  for (let period = band[0]; period <= band[1] + 1e-9; period += 0.02) {
    const candidate = fitAtFrequency(times, values, (2 * Math.PI) / period)
    if (candidate && (!best || candidate.residual < best.residual)) best = candidate
  }
  return best
}

/** 角距离折到 [-π, π]，守教员指定的相位误差 */
export function phaseDistance(alpha, beta) {
  let delta = (alpha - beta) % (2 * Math.PI)
  if (delta > Math.PI) delta -= 2 * Math.PI
  if (delta < -Math.PI) delta += 2 * Math.PI
  return Math.abs(delta)
}

export function overlap(a, b) {
  const lo = Math.max(a[0], b[0])
  const hi = Math.min(a[1], b[1])
  return hi > lo ? [lo, hi] : null
}
