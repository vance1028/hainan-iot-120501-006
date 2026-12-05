import { EventStore } from './store.mjs'
import { createReducer } from './domain.mjs'
import { WaveField } from './field.mjs'
import {
  buildSegments, cleanWithin, flattenSamples, incidentFingerprint, fingerprintsAgree, readingRms,
} from './segments.mjs'
import { overlap } from './physics.mjs'

const GAUGES = ['height-old', 'height-new']

/**
 * 本地浪槽办理服务。
 * 持有事件存储与合成浪场，对外提供可审计的轮次、台架、相机与配对办理动作。
 */
export class FlumeService {
  constructor(config, clients, logPath) {
    this.config = config
    this.clients = clients
    this.store = new EventStore(logPath, createReducer(config))
    this.field = new WaveField(config, clients)
    this.quietStreak = 0
    this.roundCounter = 0
    this.pairCounter = 0
  }

  async init() {
    await this.store.load()
    this.field.t = this.store.state.clock
  }

  get state() {
    return this.store.state
  }

  /** 登记新模型；baseline 为先入水模型为第一位教员保留的真实初始读数，只存不改 */
  async registerModel({ modelId, instructor, position, damping, baseline }) {
    const known = this.config.venue.models[modelId]
    const modelDamping = damping ?? known?.damping
    if (!Number.isFinite(position) || modelDamping === undefined) {
      throw new Error('模型位置与阻尼缺失，无法登记')
    }
    if (baseline && this.state.models[modelId]?.baseline) {
      throw new Error('该模型的真实初始读数已保留，基线不可覆盖')
    }
    await this.store.append('model-registered', {
      modelId, instructor, position, damping: modelDamping,
      baseline: baseline ?? null, at: this.field.t,
    })
    this.field.syncBench(this.state.bench.positions)
    return this.state.models[modelId]
  }

  /** 推进一步：合成读数经设备台架回环，登记为带参考时刻的证据事件 */
  async tick() {
    const produced = await this.field.tick()
    await this.store.append('clock', { at: this.field.t })
    for (const packet of Object.values(produced)) {
      if (!packet.delivered || !packet.record?.device) continue
      // 相机包没有 samples 字段但带 clip，必须照常摄入
      await this.ingest(packet.record)
      // 断连期间的见证缓存经备用网关重发：逐份登记，主键去重，断口切段不拼接
      for (const witness of packet.backlog ?? []) {
        witness.boot = witness.auxBoot
        witness.sequence = witness.auxSequence
        await this.ingest(witness)
      }
    }
    await this.detectQuiet()
    return this.field.t
  }

  async ingest(record) {
    const state = this.state
    if (record.device === 'camera') {
      if (!record.clip) return
      const clip = {
        id: `clip-${state.clipOrder.length + 1}`,
        ...record.clip,
        boot: record.boot,
        sequence: record.sequence,
        windowStart: record.clip.at,
      }
      await this.store.append('clip-recorded', { clip })
      return
    }
    const previous = state.readings[record.device]?.at(-1)
    const normalized = {
      ref: this.field.t,
      refAtSample: record.at ?? null,
      device: record.device,
      boot: record.boot,
      sequence: record.sequence,
      streamSeq: record.streamSeq,
      tick: record.tick,
      gateway: record.gateway ?? 'primary',
      samples: record.samples,
      validCount: record.validCount,
      rangeFlag: record.rangeFlag,
      depth: record.depth,
      prevStreamSeq: previous?.streamSeq ?? null,
    }
    if (record.gateway === 'aux' && record.at) normalized.ref = record.at
    await this.store.append('reading', { record: normalized })
  }

  /**
   * 静默判定：两台盒连续 quietHold 秒 RMS 低于噪声地板。
   * 只在推板已回位（stopped）之后才确认——传播途中的低读数不算静默，
   * 停板反馈本身也不能替代能量判定。
   */
  async detectQuiet() {
    const cfg = this.config.service
    const active = this.state.roundOrder
      .map(id => this.state.rounds[id])
      .find(r => r.status === 'running' || r.status === 'stopped')
    if (!active || active.status !== 'stopped' || active.quietAt !== null) {
      this.quietStreak = 0
      return
    }
    const low = GAUGES.every(id => {
      const record = this.state.readings[id]?.at(-1)
      return record && readingRms(record) < cfg.noiseFloor
    })
    this.quietStreak = low ? this.quietStreak + 1 : 0
    if (this.quietStreak === cfg.quietHoldSeconds) {
      await this.store.append('round-quiet', { roundId: active.id, quietAt: this.field.t })
      this.quietStreak = 0
    }
  }

  isVenueQuiet() {
    const cfg = this.config.service
    return GAUGES.every(id => {
      const history = this.state.readings[id] ?? []
      if (!history.length) return true // 尚未发浪的空槽
      const recent = history.slice(-cfg.quietHoldSeconds)
      return recent.length === cfg.quietHoldSeconds &&
        recent.every(record => readingRms(record) < cfg.noiseFloor)
    })
  }

  /** 下发新一轮设置。非静默时拒绝——正在推进的推板与未衰减波不得当成空槽。 */
  async startRound({ periodCmdTenths, duration, window = null, models = null, options = {} }) {
    if (!this.isVenueQuiet()) {
      throw new Error('槽内尚未静默（回波未衰减），不能开启新一轮')
    }
    const running = this.state.roundOrder.some(id =>
      ['scheduled', 'running', 'stopped'].includes(this.state.rounds[id].status))
    if (running) throw new Error('上一轮尚未关闭')
    const roundId = `round-${++this.roundCounter}`
    const program = this.field.scheduleRound(roundId, periodCmdTenths, duration, options)
    await this.store.append('round-scheduled', {
      roundId,
      periodCmd: program.periodCmd,
      duration,
      models: models ?? this.state.bench.plates,
      window,
    })
    await this.store.append('round-started', { roundId, at: this.field.t + 1 })
    for (let i = 0; i < duration; i++) {
      await this.tick()
      await this.captureHome(roundId) // 自然跑完时由位置反馈补登记回位
    }
    this.quietStreak = 0
    return { roundId, program }
  }

  /** 实际停浪：写入推板停指令；回位时刻以后续位置反馈 home=1 为准 */
  async stopRound(roundId) {
    const round = this.state.rounds[roundId]
    if (!round) throw new Error('未知轮次')
    if (!['running', 'scheduled'].includes(round.status)) return round
    this.field.stopPaddle()
    this.pendingStop = roundId
    await this.tick()
    await this.captureHome(roundId)
    return this.state.rounds[roundId]
  }

  /** 从推板位置反馈捕获实际回位，落 round-stopped（只证明停止送浪，不证明无回波） */
  async captureHome(roundId) {
    const current = this.state.rounds[roundId]
    if (!current || current.status !== 'running' || current.homeAt !== null) return
    const paddle = this.field.lastPaddle
    if (paddle?.home === 1 && paddle.roundId === roundId && this.field.t > (current.startAt ?? 0)) {
      await this.store.append('round-stopped', {
        roundId,
        stopAt: this.field.t - this.config.service.paddleHomeLag,
        homeAt: this.field.t,
      })
      this.pendingStop = null
    }
  }

  /** 推进到静默并关闭轮次 */
  async settleRound(roundId, maxTicks = 60) {
    const round = this.state.rounds[roundId]
    if (round.status === 'running') await this.stopRound(roundId)
    for (let i = 0; i < maxTicks; i++) {
      if (this.state.rounds[roundId].status === 'quiet') break
      await this.tick()
      await this.captureHome(roundId)
    }
    const current = this.state.rounds[roundId]
    if (current.quietAt === null) throw new Error('等待静默超时')
    await this.store.append('round-incident', {
      roundId,
      incident: this.deriveIncident(roundId),
    })
    await this.store.append('round-closed', { roundId, at: this.field.t })
    return this.state.rounds[roundId]
  }

  /** 由上游旧盒实测段反演该轮真实入射条件（不采用推板设定周期） */
  deriveIncident(roundId) {
    const round = this.state.rounds[roundId]
    const band = this.config.venue.waveBands['trial-7']
    const window = round.window ?? this.roundSpan(round)
    const segment = this.segmentFor('height-old', roundId, window)
    if (!segment) return null
    const samples = flattenSamples(segment, cleanWithin(segment, window))
      .map(s => ({ ...s, t: s.t - (round.startAt ?? 0) }))
    return incidentFingerprint(samples, band, 0)
  }

  /** 一轮的自然证据区间：推板离位到回位（回波段在段构建时另行切除） */
  roundSpan(round) {
    return [round.startAt ?? 0, round.homeAt ?? round.closedAt ?? this.field.t]
  }

  segmentFor(deviceId, roundId, window) {
    const round = this.state.rounds[roundId]
    const readings = (this.state.readings[deviceId] ?? []).filter(r =>
      r.roundId === roundId && r.ref >= window[0] && r.ref <= window[1])
    if (!readings.length) return null
    const point = deviceId === 'height-old' ? this.config.service.points.up : this.config.service.points.down
    const travel = point / this.config.service.waveSpeed
    return buildSegments(deviceId, readings, this.config, round, travel)
      .filter(s => s.cleanRanges.length > 0)
      .sort((a, b) => b.records.length - a.records.length)[0] ?? null
  }

  /** 相机换挡：写裁剪寄存器，下一拍回读形成候选片段 */
  async shiftCamera(channel, firstFrame, lastFrame, plateId) {
    // 只要存在未静默关闭的轮次，槽内就有在役浪或回波，相机可见面积据此收缩
    const liveRound = this.state.roundOrder
      .map(id => this.state.rounds[id])
      .find(r => ['running', 'stopped'].includes(r.status))
    this.field.surfaceActive = Boolean(liveRound)
    try {
      await this.clients.camera.write(this.field.deviceTick('camera'),
        [channel, firstFrame, lastFrame, ...this.config.service.views[channel], plateId])
    } catch {
      // 相机链路断开时换挡指令送达不了：片段不会形成，待重连后补拍
    }
    this.field.queueCrop(channel, firstFrame, lastFrame, plateId)
    await this.tick()
    return this.state.clips[this.state.clipOrder.at(-1)]
  }

  /** 台架换板确认；未确认前同轮相机片段只能停留在候选范围 */
  async confirmReposition({ id, modelId, position, from }) {
    const model = this.config.venue.models[modelId]
    if (!model) throw new Error('场地没有该阻尼板')
    const state0 = this.state
    const request = state0.bench.reposition
    if (from && request && request.from !== from) {
      throw new Error('换板来源与待办换板不一致')
    }
    this.state.bench.positions[modelId] = position
    this.field.syncBench(this.state.bench.positions)
    await this.store.append('reposition-confirmed', {
      id: id ?? request?.id ?? `rep-${Date.now()}`, modelId, position, at: this.field.t,
    })
    // 确认后把指向该板的候选片段转正
    for (const clipId of this.state.clipOrder) {
      const clip = this.state.clips[clipId]
      if (clip.plateId === modelId && clip.range === 'candidate') {
        await this.store.append('clip-promoted', { clipId })
      }
    }
  }

  /** 两个班对同一发浪口提出跨窗冲突操作：安排停浪、回读与下轮，并向两班留通知 */
  async resolveConflict({ requestedBy, keepPlan, replacePlan, reason }) {
    const notice = {
      id: `notice-${this.state.notices.length + 1}`,
      at: this.field.t,
      requestedBy,
      reason,
      decision: '安排一次实际停浪、回读和下一轮',
      keepPlan,
      replacePlan,
      nextEvidence: null,
    }
    // 先实际停浪
    const active = this.state.roundOrder
      .map(id => this.state.rounds[id])
      .find(r => ['running', 'stopped'].includes(r.status))
    if (active) {
      if (active.status === 'running') await this.stopRound(active.id)
      await this.settleRound(active.id)
      notice.nextEvidence = `轮次 ${active.id} 已停浪并回读至静默（${this.state.rounds[active.id].quietAt}s）`
    }
    await this.store.append('notice', notice)
    return notice
  }

  /** 记录待办换板（未上台架确认前不影响在位证据） */
  async scheduleReposition({ id, from, to, position, earliest }) {
    const conflict = this.state.bench.keptRounds.size > 0
    await this.store.append('reposition-scheduled', {
      id, from, to, position, earliest, at: this.field.t, conflict,
    })
    return this.state.bench.reposition
  }

  async keepBench(roundId) {
    await this.store.append('bench-kept', { roundId, at: this.field.t })
  }

  // ── 配对引擎 ───────────────────────────────────────────────────────────

  /**
   * 提交一笔配对请求。允许只对满足条件的部分曲线给结论；
   * 换窗或补拍后可再提交下一笔，旧结论保持不可变。
   */
  async requestPair(request) {
    const id = request.id ?? `pair-${++this.pairCounter}`
    const stored = {
      id,
      at: this.field.t,
      pair: request.pair,
      wave: request.wave,
      firstWindow: request.firstWindow ?? null,
      latest: request.latest ?? null,
      maxWindow: request.maxWindow ?? null,
      acceptedCrops: request.acceptedCrops ?? null,
      rounds: request.rounds ?? null,
      note: request.note ?? null,
    }
    await this.store.append('pair-requested', { request: stored })
    const result = this.evaluatePair(stored)
    await this.store.append('pair-result', { result })
    return result
  }

  evaluatePair(request) {
    const band = this.config.venue.waveBands[request.wave]
    const dutyWindows = this.config.venue.windows
    const limits = []
    if (request.firstWindow) limits.push(request.firstWindow)
    if (request.latest !== null && request.latest !== undefined) {
      limits.push([dutyWindows[0][0], request.latest])
    }
    if (request.maxWindow) limits.push(request.maxWindow)
    const [leftId, rightId] = request.pair

    const leftHalf = this.bestHalf(leftId, request, band)
    const rightHalf = this.bestHalf(rightId, request, band)
    const reasons = []
    if (!leftHalf) reasons.push(`模型 ${leftId} 在允许窗内没有合格半份观测`)
    if (!rightHalf) reasons.push(`模型 ${rightId} 在允许窗内没有合格半份观测`)
    if (leftHalf && rightHalf) {
      const agreement = fingerprintsAgree(leftHalf.incident, rightHalf.incident, band)
      reasons.push(...agreement.reasons)
      const sameRound = leftHalf.roundId === rightHalf.roundId
      // 同轮配对要求两份干净窗有时间交集；跨轮配对的共同证据是“同一入射条件”，
      // 各自干净窗独立成立即可，结论分别登记两个证据窗，不做跨轮拼接
      const intersection = overlap(leftHalf.window, rightHalf.window)
      if (sameRound && !intersection) reasons.push('同轮两份观测的干净证据窗没有交集')
      if (sameRound && intersection &&
        intersection[1] - intersection[0] < this.config.service.minPairWindow) {
        reasons.push(`共同证据窗不足 ${this.config.service.minPairWindow}s`)
      }
      const windowOk = !sameRound || (intersection &&
        intersection[1] - intersection[0] >= this.config.service.minPairWindow)
      if (agreement.ok && windowOk) {
        const commonWindow = sameRound ? intersection
          : { sameRound: false, windows: [leftHalf.window, rightHalf.window] }
        const result = {
          requestId: request.id,
          status: 'paired',
          at: this.field.t,
          pair: request.pair,
          sameRound,
          commonWindow,
          halves: [leftHalf, rightHalf],
          phaseError: agreement.phaseError ?? 0,
          conclusion: sameRound
            ? `在 [${intersection.join(', ')}] 秒窗内，两份观测入射条件一致，可比较底形反射`
            : `跨轮配对：两轮入射指纹一致（相位误差 ${(agreement.phaseError ?? 0).toFixed(3)}rad），` +
              `各自干净窗分别登记，未做跨轮拼接，可比较底形反射`,
        }
        return result
      }
    }
    return {
      requestId: request.id,
      status: reasons.length ? 'rejected' : 'insufficient',
      at: this.field.t,
      pair: request.pair,
      commonWindow: null,
      halves: [leftHalf, rightHalf].filter(Boolean).map(h => h.modelId),
      reasons,
      conclusion: '本轮证据不足，允许补拍后提交下一笔配对请求；不得跨段拼补旧曲线',
    }
  }

  /** 为一块板挑出请求范围内最优的半份观测 */
  bestHalf(modelId, request, band) {
    const model = this.state.models[modelId]
    if (!model) return null
    const dutyWindows = this.config.venue.windows
    const candidateRounds = (request.rounds ?? this.state.roundOrder)
      .map(id => this.state.rounds[id])
      .filter(r => r.status === 'closed' && r.models?.includes(modelId))
    const candidates = []
    for (const round of candidateRounds) {
      // 证据域始终是轮次的物理生命周期（启动到回位）；显式轮次窗是课程测区标注，
      // 请求级的 firstWindow/latest/maxWindow 才做硬性裁剪
      let window = this.roundSpan(round)
      if (request.firstWindow) {
        window = overlap(window, request.firstWindow)
        if (!window) continue
      }
      if (request.latest !== null && request.latest !== undefined) {
        window = overlap(window, [dutyWindows[0][0], request.latest])
        if (!window) continue
      }
      if (request.maxWindow) {
        window = overlap(window, request.maxWindow)
        if (!window) continue
      }
      const half = this.buildHalf(model, round, window, request, band)
      if (half) candidates.push(half)
    }
    candidates.sort((a, b) => (b.window[1] - b.window[0]) - (a.window[1] - a.window[0]))
    return candidates[0] ?? null
  }

  buildHalf(model, round, window, request, band) {
    const gaugeId = model.zone === 'up' ? 'height-old' : 'height-new'
    const segment = this.segmentFor(gaugeId, round.id, window)
    if (!segment) return null
    const clean = cleanWithin(segment, window)
    if (!clean.length) return null
    const merged = [clean[0][0], clean.at(-1)[1]]
    if (merged[1] - merged[0] < this.config.service.minPairWindow) return null
    // 入射条件统一由上游旧盒反演：两块底形的对照必须建立在同一发浪口的同一入射浪上；
    // 模型本地测区（新盒）的测量保留在 local 字段，供反射差异分析
    const upstream = this.segmentFor('height-old', round.id, window)
    if (!upstream) return null
    const upstreamClean = cleanWithin(upstream, window)
    if (!upstreamClean.length) return null
    const upTravel = this.config.service.points.up / this.config.service.waveSpeed
    // 跨轮可比：样点时间折到轮次相对原点（发浪时刻为 0），指纹相位与绝对时钟解耦
    const upSamples = flattenSamples(upstream, upstreamClean)
      .map(s => ({ ...s, t: s.t - (round.startAt ?? 0) }))
    const incident = incidentFingerprint(upSamples, band, 0, upTravel)
    if (!incident) return null
    const localSamples = flattenSamples(segment, clean)
    // 相机片段必须已确认；换板未确认时同轮片段只留在候选范围，不能进结论。
    // 片段可在轮次静默后、下一轮启动前补拍（同属该轮证据窗口），故时间域不要求早于关闭时刻。
    const nextRoundStart = this.state.roundOrder
      .map(id => this.state.rounds[id])
      .filter(r => r.startAt !== null && r.startAt > round.startAt)
      .sort((a, b) => a.startAt - b.startAt)[0]?.startAt ?? this.field.t + 1
    const clip = this.state.clipOrder
      .map(id => this.state.clips[id])
      .find(c => c.plateId === model.id && c.at >= round.startAt && c.at < nextRoundStart &&
        c.at >= window[0] && c.at <= window[1] + this.config.service.quietHoldSeconds &&
        (!request.acceptedCrops || request.acceptedCrops.includes(c.channel)) &&
        c.range === 'confirmed')
    if (!clip) return null
    return {
      modelId: model.id,
      roundId: round.id,
      gauge: gaugeId,
      segmentId: segment.id,
      window: merged,
      incident,
      local: {
        gauge: gaugeId,
        sampleCount: localSamples.length,
        rms: readingRms({ samples: localSamples }),
      },
      clip: clip.id,
      provenance: {
        boot: segment.boot,
        segmentStart: segment.startRef,
        segmentEnd: segment.endRef,
        clippedRanges: segment.clippedRanges,
        echoRanges: segment.echoRanges,
        upstreamSegment: upstream.id,
      },
    }
  }

  // ── 断连与重连 ─────────────────────────────────────────────────────────

  async detach(deviceId) {
    this.field.setGate(deviceId, false)
    await this.store.append('device-status', { device: deviceId, online: false, at: this.field.t })
  }

  async attach(deviceId) {
    this.field.setGate(deviceId, true)
    await this.store.append('device-status', { device: deviceId, online: true, at: this.field.t })
  }

  /** 教员从曾领到的报告反查有效观测 */
  lookupReport(requestId) {
    const result = this.state.pairResults.find(r => r.requestId === requestId)
    if (!result) return null
    return {
      ...result,
      evidence: (result.halves ?? []).map(half => ({
        ...half,
        readings: this.state.readings[half.gauge]?.filter(r =>
          r.roundId === half.roundId && r.ref >= half.window[0] && r.ref <= half.window[1]).length ?? 0,
      })),
    }
  }
}
