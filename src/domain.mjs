/**
 * 领域归约器：把只追加事件归约成当前状态。
 * 纯函数，不做 IO；所有判定阈值经 config 注入。
 */
export function createReducer(config) {
  const initial = () => ({
    clock: 0,
    models: {},
    bench: {
      plates: [],
      positions: {},
      confirmedAt: 0,
      reposition: null,
      keptRounds: new Set(),
    },
    rounds: {},
    roundOrder: [],
    readings: {},
    readingKeys: new Set(),
    clips: {},
    clipOrder: [],
    requests: {},
    pairResults: [],
    notices: [],
    detachments: {},
    devices: Object.fromEntries(config.site.devices.map(d => [d.id, { online: true, boot: null }])),
  })

  function tagReading(state, record) {
    // 找到覆盖该参考时刻的轮次；回波段 = 推板已回位但槽内尚未静默
    const owner = state.roundOrder
      .map(id => state.rounds[id])
      .find(r => record.ref >= r.startAt && (r.quietAt === null ? true : record.ref < r.quietAt))
    record.roundId = owner ? owner.id : null
    record.echo = Boolean(owner && owner.homeAt !== null && record.ref >= owner.homeAt &&
      (owner.quietAt === null || record.ref < owner.quietAt))
    return record
  }

  return function reducer(prev, event) {
    if (!prev || event.type === 'init') return initial()
    const state = structuredClone(prev)
    // structuredClone 后 Set 仍然是 Set
    switch (event.type) {
      case 'clock':
        state.clock = event.at
        break

      case 'model-registered': {
        state.models[event.modelId] = {
          id: event.modelId,
          instructor: event.instructor,
          position: event.position,
          damping: event.damping,
          zone: config.service.zoneOf(event.position),
          baseline: event.baseline ?? null,
          registeredAt: event.at,
        }
        if (!state.bench.plates.includes(event.modelId)) {
          state.bench.plates.push(event.modelId)
          state.bench.positions[event.modelId] = event.position
        }
        break
      }

      case 'round-scheduled': {
        state.rounds[event.roundId] = {
          id: event.roundId,
          status: 'scheduled',
          periodCmd: event.periodCmd,
          duration: event.duration,
          startAt: null,
          stopAt: null,
          homeAt: null,
          quietAt: null,
          closedAt: null,
          models: event.models,
          window: event.window ?? null,
          incident: null,
        }
        state.roundOrder.push(event.roundId)
        break
      }

      case 'round-started': {
        const round = state.rounds[event.roundId]
        round.status = 'running'
        round.startAt = event.at
        break
      }

      case 'round-stopped': {
        const round = state.rounds[event.roundId]
        round.status = 'stopped'
        round.stopAt = event.stopAt
        round.homeAt = event.homeAt // 位置反馈只证明停止送浪，不证明无回波
        break
      }

      case 'round-quiet': {
        const round = state.rounds[event.roundId]
        round.quietAt = event.quietAt
        round.status = 'quiet'
        break
      }

      case 'round-closed': {
        const round = state.rounds[event.roundId]
        round.closedAt = event.at
        round.status = 'closed'
        break
      }

      case 'round-incident': {
        state.rounds[event.roundId].incident = event.incident
        break
      }

      case 'reading': {
        // 主键含网关：同一 boot/seq 经主、备两个网关到达是两份独立来件，
        // 只有完全同坐标同网关的重发才去重
        const key = `${event.record.device}/${event.record.gateway}/${event.record.boot}/${event.record.sequence}`
        if (state.readingKeys.has(key)) break
        state.readingKeys.add(key)
        const device = state.readings[event.record.device] ?? []
        const last = device[device.length - 1]
        const record = tagReading(state, { ...event.record })
        // 备用网关副本若与已登记的主网关证据同 boot/seq，标记为重复，不新增断口
        const primaryKey = `${event.record.device}/primary/${event.record.boot}/${event.record.sequence}`
        const duplicateOfPrimary = event.record.gateway === 'aux' && state.readingKeys.has(primaryKey)
        record.duplicate = duplicateOfPrimary
        // 断口：重启换 boot，或流内序号不连续（断连丢段）；断口两侧只切段、不拼接
        record.gap = !duplicateOfPrimary && Boolean(last && (last.boot !== record.boot ||
          record.streamSeq !== (last.streamSeq ?? 0) + 1))
        if (duplicateOfPrimary) break // 主网关已有该证据，备用副本只留键、不入段
        device.push(record)
        const cap = config.service.readingRingSize
        state.readings[event.record.device] = device.length > cap ? device.slice(-cap) : device
        state.devices[event.record.device].boot = record.boot
        break
      }

      case 'device-status': {
        state.devices[event.device].online = event.online
        state.detachments[event.device] = event.online
          ? (state.detachments[event.device] ?? null)
          : event.at
        break
      }

      case 'camera-write':
        // 相机换挡写帧只是下发；可见面积以随后注入的 clip 为准
        break

      case 'clip-recorded': {
        state.clips[event.clip.id] = event.clip
        state.clipOrder.push(event.clip.id)
        break
      }

      case 'clip-promoted': {
        const clip = state.clips[event.clipId]
        if (clip) clip.range = 'confirmed'
        break
      }

      case 'reposition-scheduled':
        state.bench.reposition = { ...event, status: 'scheduled' }
        break

      case 'reposition-confirmed': {
        state.bench.positions[event.modelId] = event.position
        if (state.bench.reposition && state.bench.reposition.id === event.id) {
          state.bench.reposition.status = 'confirmed'
        }
        state.bench.confirmedAt = event.at
        break
      }

      case 'bench-kept':
        state.bench.keptRounds.add(event.roundId)
        break

      case 'pair-requested':
        state.requests[event.request.id] = { ...event.request, status: 'open' }
        break

      case 'pair-result': {
        state.pairResults.push(event.result)
        if (state.requests[event.result.requestId]) {
          state.requests[event.result.requestId].status = event.result.status
        }
        break
      }

      case 'notice':
        state.notices.push({ ...event })
        break

      default:
        break
    }
    return state
  }
}
