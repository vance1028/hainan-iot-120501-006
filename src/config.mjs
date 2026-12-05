import { readFile } from 'node:fs/promises'

/**
 * 载入场地资料与服务参数。
 * venue.json 是现场设备表与业务边界；service.json 仅放办理服务自身的合成物理常量，
 * 缺失时使用内置默认值，不改动场地文件。
 */
export async function loadConfig(sitePath, overridePath) {
  const site = JSON.parse(await readFile(sitePath, 'utf8'))
  let overrides = {}
  if (overridePath) {
    try {
      overrides = JSON.parse(await readFile(overridePath, 'utf8'))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  const venue = site.venue
  const defaults = {
    // 波高盒量程（厘米），新旧盒共用；新盒另有量程标志位
    gaugeRange: 15,
    // 无浪噪声地板（厘米 RMS），旧盒空闲也有噪声
    noiseFloor: 2,
    // 两盒连续低于噪声地板多少秒才确认槽内静默
    quietHoldSeconds: 4,
    // 合成波速（厘米/秒）
    waveSpeed: 25,
    // 两个测点：旧盒在上游测点 1，新盒在下游测点 2（与设备 idle 的测点号一致）
    points: { up: 12, down: 48 },
    // 每秒两份读数，每份 3 个样，采样间隔 0.5 秒；台账时间轴唯一连续
    readingsPerSecond: 2,
    samplePeriod: 0.5,
    samplesPerReading: 3,
    tickSeconds: 1,
    // 配对共同证据窗最短时长（秒），至少覆盖一个完整浪
    minPairWindow: 4,
    // 两个相机通道各自朝向的可见视野边界
    views: { 1: [4, 30], 2: [30, 56] },
    // 推板本地控制器在断连后仍能执行完一轮的机械回位滞后
    paddleHomeLag: 1,
    // 读数环形保留条数（事件日志全量保留，内存只留近期）
    readingRingSize: 4000,
  }
  const service = { ...defaults, ...overrides }

  // 模型回波衰减时长：优先场地 reflection 区间中值，否则按阻尼推算
  service.echoTau = model => {
    const range = venue.reflection?.[model.id]
    if (range) return (range[0] + range[1]) / 2
    return 14 * (1 - model.damping)
  }
  // 回波初幅比：阻尼越弱回波越强
  service.echoFactor = model => 1 - model.damping
  // 模型所在测区：按位置归入场地 sampleBounds
  service.zoneOf = position => {
    const [upLo, upHi] = venue.sampleBounds.up
    const [downLo, downHi] = venue.sampleBounds.down
    if (position >= upLo && position <= upHi + 1) return 'up'
    if (position >= downLo - 1 && position <= downHi) return 'down'
    return position < (upHi + downLo) / 2 ? 'up' : 'down'
  }
  return { site, venue, service }
}
