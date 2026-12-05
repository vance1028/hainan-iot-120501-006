import { pseudoNoise } from './physics.mjs'
import { VirtualClock } from './clock.mjs'

/**
 * 合成浪场：每推进一步（一个班次秒）生成两台波高盒的实测读数与相机可见面积。
 * 关键真实性约束：
 *  1. 推板设定周期不是真实浪形——场端加隐藏机械偏置，真实周期只能由实测反演；
 *  2. 推板回位反馈只代表停止送浪，回波按各模型的 reflection 时长继续衰减；
 *  3. 正在推进的推板与其未衰减的波不提供空槽读数；
 *  4. 旧盒无浪也有噪声，缓冲首号按 256 回绕；新盒给测深、有效个数、量程标志。
 */
export class WaveField {
  constructor(config, clients, benchPositions = null) {
    this.config = config
    this.clients = clients
    // 台架实际在位板与位置由办理侧确认后同步；未同步时退回场地静态表
    this.benchPositions = benchPositions
    this.clock = new VirtualClock(0)
    this.t = 0
    this.program = null // 推板本地控制器的当前一轮程序（断连也会跑完）
    this.paddleSeqBase = 0
    this.streamSeq = Object.fromEntries(Object.keys(clients).map(id => [id, 0]))
    this.bufferHead = { 'height-old': 0, 'height-new': 0 }
    this.pendingCrops = []
    this.cropsThisSecond = 0
    this.gates = Object.fromEntries(Object.keys(clients).map(id => [id, true]))
    this.witness = Object.fromEntries(Object.keys(clients).map(id => [id, []]))
    this.oldCount = 0
    // 样点台账：每个波高盒一条唯一、连续的半秒时间轴，读数只做切窗
    this.ledger = { 'height-old': [], 'height-new': [] }
    this.lastPaddle = null
    this.activeRound = null
    this.surfaceActive = false
  }

  setGate(deviceId, open) {
    this.gates[deviceId] = open
  }

  /** 台架换板确认后同步实际位置 */
  syncBench(positions) {
    this.benchPositions = { ...positions }
  }

  /** 下发推板一轮程序。真实周期 = 设定周期 + 隐藏偏置（超出共同浪形范围的轮由此产生） */
  scheduleRound(roundId, periodCmdTenths, durationSeconds, options = {}) {
    const periodCmd = periodCmdTenths / 10
    const bias = options.periodBias ?? pseudoBias(roundId)
    const round = {
      id: roundId,
      periodCmd,
      periodActual: round2(periodCmd + bias),
      amp: options.amplitude ?? 8.5,
      startAt: this.t + 1,
      duration: durationSeconds,
      stopAt: null,
      homeAt: null,
    }
    this.program = round
    this.activeRound = round
    return round
  }

  /** 停浪指令：推板在本秒内回位，位置反馈给出实际回位时刻；回波另由物理层衰减 */
  stopPaddle() {
    if (this.program && this.program.stopAt === null) {
      this.program.stopAt = this.t
      this.program.homeAt = this.t + this.config.service.paddleHomeLag
    }
  }

  /** 换挡：写入相机裁剪寄存器，下一物理步由相机回读形成片段 */
  queueCrop(channel, firstFrame, lastFrame, plateId) {
    this.pendingCrops.push({ channel, firstFrame, lastFrame, plateId })
  }

  async tick() {
    this.t = this.clock.advance(1)
    this.cropsThisSecond = 0
    const produced = {}
    const running = this.program && !this.program.done ? this.program : null
    if (running) this.advancePaddle(running)
    if (this.program?.done && this.t >= (this.program.homeAt ?? -1)) {
      this.program = null
      this.activeRound = null
    }
    // 每秒两份读数，提高波形反演的采样密度
    for (let sub = 0; sub < this.config.service.readingsPerSecond; sub++) {
      this.subTick = sub
      for (const deviceId of ['height-old', 'height-new']) {
        const record = this.gaugeReading(deviceId, running)
        const packet = await this.publish(deviceId, record)
        const key = sub === 0 ? deviceId : `${deviceId}-${sub}`
        produced[key] = packet
      }
    }
    for (const crop of this.pendingCrops.splice(0)) {
      const clip = this.cameraReading(crop, running)
      produced.camera = await this.publish('camera', clip)
    }
    return produced
  }

  advancePaddle(round) {
    const lag = this.config.service.paddleHomeLag
    const plannedEnd = round.startAt + round.duration - 1
    const drive = this.clients.paddle
    if (!this.gates.paddle) return // 断连：本地控制器继续机械执行，但不回送
    let position, moving, home, seq
    if (this.t < round.startAt) {
      [position, moving, home] = [0, 0, 1]
    } else if (round.stopAt === null && this.t <= plannedEnd) {
      [position, moving, home] = [1, 1, 0]
    } else {
      const stopAt = round.stopAt ?? plannedEnd
      const homeAt = stopAt + lag
      round.stopAt = stopAt
      round.homeAt = homeAt
      if (this.t < homeAt) {
        [position, moving, home] = [1, 1, 0]
      } else {
        [position, moving, home] = [0, 0, 1]
        if (this.program?.id === round.id && this.t >= homeAt) {
          this.program = { ...round, done: true }
        }
      }
    }
    seq = this.paddleSeqBase + 1
    this.paddleSeqBase += 1
    const values = [Number(round.id.replace(/\D/g, '')) % 256, Math.round(round.periodCmd * 10),
      position, moving, home, seq % 256]
    this.lastPaddle = { at: this.t, values, position, moving, home, roundId: round.id }
    drive.observe(this.deviceTick('paddle'), values).catch(() => {})
  }

  /** 单个时刻、单个测点的波形样点：入射波 + 停板后回波 + 噪声，含量程截断 */
  waveSample(sampleTime, round, point, deviceId) {
    const cfg = this.config.service
    let wave = 0
    let echo = 0
    let active = false
    if (round && round.startAt <= sampleTime) {
      const travel = point / cfg.waveSpeed
      const sinceStart = sampleTime - round.startAt - travel
      const stopped = round.homeAt !== null && sampleTime >= round.homeAt
      const envelope = sinceStart >= 0 && !stopped ? Math.min(1, (sinceStart + 1) / 2) : 0
      if (envelope > 0) {
        active = true
        wave = round.amp * envelope * Math.sin((2 * Math.PI / round.periodActual) * sinceStart)
      }
      if (round.homeAt !== null && sampleTime >= round.homeAt) {
        const plateId = this.plateAtPoint(point)
        if (plateId) {
          const model = this.config.venue.models[plateId]
          const tau = cfg.echoTau(model)
          const factor = cfg.echoFactor(model)
          echo = round.amp * factor * Math.exp(-(sampleTime - round.homeAt) / tau) *
            Math.sin((2 * Math.PI / round.periodActual) * (sampleTime - round.homeAt))
        }
      }
    }
    const noise = cfg.noiseFloor * 0.8 * pseudoNoise(deviceId, sampleTime, 0)
    let value = round2(wave + echo + noise)
    let clipped = false
    if (Math.abs(value) >= cfg.gaugeRange) {
      value = Math.sign(value) * cfg.gaugeRange
      clipped = true
    }
    return { t: sampleTime, v: value, raw: Math.round(value * 10), clipped, active }
  }

  gaugeReading(deviceId, round) {
    const cfg = this.config.service
    const isOld = deviceId === 'height-old'
    const point = isOld ? cfg.points.up : cfg.points.down
    // 台账推进：子拍决定当前秒内的相位，读数三份样在半秒轴上唯一且与前一读数连续
    const ledger = this.ledger[deviceId]
    const sub = this.subTick ?? 0
    // 子拍末样时刻；台账样点时刻 = (index-1)*samplePeriod，首样在 -0.5s
    const endTime = (this.t - 1) + (sub + 1) / cfg.readingsPerSecond
    while (ledger.length === 0 ||
      round2((ledger.length - 1) * cfg.samplePeriod) < round2(endTime)) {
      const sampleTime = round2((ledger.length - 1) * cfg.samplePeriod)
      ledger.push(this.waveSample(sampleTime, round, point, deviceId))
    }
    const samples = ledger.slice(-cfg.samplesPerReading).map(s => ({ ...s }))
    const tick = this.deviceTick(deviceId)
    const depth = isOld ? null : 43 - Math.round(samples[samples.length - 1].v / 4)
    if (isOld) {
      this.oldCount += cfg.samplesPerReading
      const head = this.bufferHead[deviceId]
      this.bufferHead[deviceId] = (this.bufferHead[deviceId] + cfg.samplesPerReading) % this.config.venue.counterModulus
      const validCount = samples.filter(s => !s.clipped).length
      return {
        device: deviceId,
        at: this.t,
        tick,
        values: [1, head, cfg.samplesPerReading, ...samples.map(s => s.raw),
          Math.round(cfg.samplePeriod * 10)],
        samples,
        validCount,
        rangeFlag: undefined,
        depth: null,
      }
    }
    const rangeFlag = samples.some(s => s.clipped) ? 2 : 1
    return {
      device: deviceId,
      at: this.t,
      tick,
      values: [2, depth, ...samples.map(s => s.raw),
        samples.filter(s => !s.clipped).length, rangeFlag],
      samples,
      validCount: samples.filter(s => !s.clipped).length,
      rangeFlag,
      depth,
    }
  }

  cameraReading(crop) {
    const cfg = this.config.service
    const view = cfg.views[crop.channel]
    // 两侧相机换挡后看到的水面面积不同：通道 2 的视野更窄，且波浪（活跃或残波）使可见面积收缩。
    // 不依赖瞬时 program（一轮跑完即清空），而依据传入的运行态与回波时刻
    const baseSpan = view[1] - view[0]
    const round = this.program
    let choppy = 0
    const plateId = this.plateAtPoint(crop.channel === 1 ? cfg.points.up : cfg.points.down)
    if (plateId) {
      const model = this.benchPositions
        ? { damping: this.config.venue.models[plateId]?.damping ?? 0.3 }
        : this.config.venue.models[plateId]
      if (round && !round.done && round.homeAt !== null && this.t >= round.homeAt) {
        const tau = cfg.echoTau(model)
        choppy = cfg.echoFactor(model) * Math.exp(-(this.t - round.homeAt) / tau)
      } else if (this.activeRound || this.surfaceActive) {
        choppy = 0.8 // 活跃入射浪持续扰动水面
      }
    }
    // 通道 2 收缩系数更大，直接以不同收缩量裁剪两侧边界（不再取整跨度）
    const factor = crop.channel === 2 ? 0.16 : 0.07
    const inset = baseSpan * factor * choppy
    const visible = [
      view[0] + Math.round(inset * 0.4),
      view[1] - Math.round(inset * 0.6),
    ]
    const tick = this.deviceTick('camera')
    const values = [crop.channel, crop.firstFrame, crop.lastFrame, ...visible, crop.plateId]
    return {
      device: 'camera',
      at: this.t,
      tick,
      values,
      clip: {
        channel: crop.channel,
        firstFrame: crop.firstFrame,
        lastFrame: crop.lastFrame,
        visible,
        plateId: crop.plateId,
        at: this.t,
        range: 'candidate',
      },
    }
  }

  /**
   * 发布一份合成观测。
   * 链路在：observe 推进设备自身 seq，回包里的 boot/seq 是这份证据的现场坐标；
   * 断连：证据进见证缓存；重连后经备用网关补发，服务侧按设备/boot/seq 主键去重，
   * 缓存证据保留独立流序号，绝不因设备 seq 前进而被误判成同一份或被吞掉。
   */
  async publish(deviceId, record) {
    record.streamSeq = ++this.streamSeq[deviceId]
    if (!this.gates[deviceId]) {
      this.witness[deviceId].push(record)
      return { device: deviceId, delivered: false, record }
    }
    const reply = await this.clients[deviceId].observe(record.tick, record.values)
    record.boot = reply.boot
    record.sequence = reply.sequence
    record.gateway = 'primary'
    const backlog = this.witness[deviceId].splice(0)
    const buffered = []
    for (const old of backlog) {
      const auxReply = await this.clients[deviceId].observe(old.tick, old.values).catch(() => null)
      if (auxReply) {
        old.auxBoot = auxReply.boot
        old.auxSequence = auxReply.sequence
        old.gateway = 'aux'
        buffered.push(old)
      }
    }
    return { device: deviceId, delivered: true, record, backlog: buffered }
  }

  /** 台架上离测点最近的板（按当前登记位置） */
  plateAtPoint(point) {
    const positions = this.benchPositions
      ? Object.entries(this.benchPositions).map(([id, position]) => ({ id, position }))
      : Object.entries(this.config.venue.models).map(([id, model]) => ({ id, position: model.position }))
    let best = null
    let bestDistance = Infinity
    for (const { id, position } of positions) {
      const distance = Math.abs(position - point)
      if (distance < bestDistance) {
        bestDistance = distance
        best = id
      }
    }
    return best
  }

  deviceTick(deviceId) {
    const device = this.config.site.devices.find(d => d.id === deviceId)
    return (device.clock.offset + this.t) % 65536
  }
}

function round2(x) {
  return Math.round(x * 100) / 100
}

/** 由轮号生成确定的隐藏周期偏置：多数轮贴近设定值，少数轮把真实周期推出共同浪形范围 */
function pseudoBias(roundId) {
  let h = 0
  for (const ch of String(roundId)) h = (h * 31 + ch.charCodeAt(0)) % 97
  // -0.30 ~ +0.30 秒，步长 0.05；设定 4.5s 时多数轮落在 [4,5] 浪带内，少数越界
  return Math.round(((h % 13) - 6) / 2) / 10
}
