import assert from 'node:assert/strict'
import { test } from 'node:test'

import { makeHarness } from './helpers/harness.mjs'

async function roundWithClips(h, opts) {
  const svc = h.service
  const { roundId } = await svc.startRound(opts)
  await svc.shiftCamera(1, 10, 40, opts.plates[0])
  await svc.shiftCamera(2, 50, 90, opts.plates[1])
  for (const [id, position] of opts.confirms) {
    await svc.confirmReposition({ id: `${roundId}-${id}`, modelId: id, position })
  }
  return svc.settleRound(roundId)
}

const baseRound = (window, extra = {}) => ({
  periodCmdTenths: 45, duration: 8, window, options: { periodBias: 0 },
  models: ['A', 'B'], plates: ['A', 'B'],
  confirms: [['A', 22], ['B', 47]], ...extra,
})

test('完整一轮：推板设定周期不等于真实浪形，真实浪形由实测反演', async () => {
  const h = await makeHarness()
  try {
    await h.registerBaseline()
    const round = await roundWithClips(h, baseRound([0, 16]))
    // 设定 4.5s；隐藏偏置被 periodBias:0 关掉时真实周期应贴近 4.5，但结论只引用实测值
    assert.ok(round.incident)
    assert.ok(round.incident.period >= 4 && round.incident.period <= 5)
    assert.ok(round.incident.waveHeight >= 9 && round.incident.waveHeight <= 14)
    // 轮次事件链完整：启动→停止（位置反馈）→静默→关闭
    assert.ok(round.startAt < round.stopAt)
    assert.ok(round.stopAt <= round.homeAt)
    assert.ok(round.homeAt < round.quietAt)
  } finally {
    await h.close()
  }
})

test('停板反馈只证明停止送浪：homeAt 之后仍有回波段，quietAt 才是无回波', async () => {
  const h = await makeHarness()
  try {
    await h.registerBaseline()
    const round = await roundWithClips(h, baseRound([0, 18]))
    const svc = h.service
    // homeAt 与 quietAt 之间的读数被标 echo，且静默晚于回位
    assert.ok(round.quietAt > round.homeAt)
    const segment = svc.segmentFor('height-old', round.id, [0, 18])
    assert.ok(segment.echoRanges.length > 0, '停板后必须仍能观测到回波')
    // 回波段不进干净集
    const { flattenSamples } = await import('../src/segments.mjs')
    const clean = flattenSamples(segment)
    const echoArrival = round.homeAt + h.config.service.points.up / h.config.service.waveSpeed
    assert.ok(clean.every(s => s.t < echoArrival || s.t >= round.quietAt))
    // 轮次未关闭（推板仍在推进、回波未衰减）时不允许开新一轮，不得把未衰减波当空槽
    const { roundId: activeId } = await svc.startRound(baseRound([20, 38]))
    await assert.rejects(() => svc.startRound(baseRound([40, 56])), /静默|上一轮/)
    await svc.settleRound(activeId)
  } finally {
    await h.close()
  }
})

test('两班在同一入射条件下取得成对观测，给出共同证据窗结论', async () => {
  const h = await makeHarness()
  try {
    await h.registerBaseline()
    await roundWithClips(h, baseRound([0, 16]))
    await roundWithClips(h, baseRound([16, 32]))
    const result = await h.service.requestPair({ id: 'pair-ok', pair: ['A', 'B'], wave: 'trial-7' })
    assert.equal(result.status, 'paired')
    assert.ok(result.commonWindow[1] - result.commonWindow[0] >= h.config.service.minPairWindow)
    assert.ok(result.phaseError <= h.config.venue.waveBands['trial-7'].phaseTolerance)
    // 两半份都带 provenance，可审计到具体段与相机片段
    assert.equal(result.halves.length, 2)
    for (const half of result.halves) {
      assert.ok(half.provenance.upstreamSegment)
      assert.ok(half.clip)
      assert.deepEqual(half.provenance.clippedRanges, [])
    }
  } finally {
    await h.close()
  }
})

test('隐藏偏置把真实周期推出浪带时，配对被拒且说明原因，不强行出结论', async () => {
  const h = await makeHarness()
  try {
    await h.registerBaseline()
    await roundWithClips(h, baseRound([0, 16], { options: { periodBias: 0.9 } }))
    const result = await h.service.requestPair({ id: 'pair-bad', pair: ['A', 'B'], wave: 'trial-7' })
    assert.equal(result.status, 'rejected')
    assert.ok(result.reasons.length > 0)
    assert.equal(result.commonWindow, null)
  } finally {
    await h.close()
  }
})

test('换板未在台架确认时，相机片段只能停留在候选范围，不能进配对结论', async () => {
  const h = await makeHarness()
  try {
    await h.registerBaseline()
    const svc = h.service
    const { roundId } = await svc.startRound(baseRound([0, 16]))
    const clip = await svc.shiftCamera(1, 10, 40, 'A')
    assert.equal(clip.range, 'candidate')
    // 只确认 B，A 的片段仍是候选
    await svc.confirmReposition({ id: 'b-only', modelId: 'B', position: 47 })
    await svc.settleRound(roundId)
    const result = await svc.requestPair({ id: 'pair-unconfirmed', pair: ['A', 'B'], wave: 'trial-7' })
    assert.notEqual(result.status, 'paired')
    assert.ok(result.reasons.some(r => r.includes('A')))
  } finally {
    await h.close()
  }
})

test('同一轮保持两块板在原位收紧测区：先班已观测段被保留可继续配对', async () => {
  const h = await makeHarness()
  try {
    await h.registerBaseline()
    const first = await roundWithClips(h, baseRound([0, 16]))
    await h.service.keepBench(first.id)
    assert.ok(h.service.state.bench.keptRounds.has(first.id))
    // 第二轮不动板，位姿确认沿用；第一轮的半份仍可被新请求引用
    await roundWithClips(h, baseRound([16, 32]))
    const result = await h.service.requestPair({ id: 'pair-keep', pair: ['A', 'B'], wave: 'trial-7' })
    assert.equal(result.status, 'paired')
  } finally {
    await h.close()
  }
})

test('换掉其中一块板后，被换的那半份需要新的可比观测，旧片段不得顶替', async () => {
  const h = await makeHarness()
  try {
    await h.registerBaseline()
    const svc = h.service
    await roundWithClips(h, baseRound([0, 16]))
    // 登记第二位教员的新阻尼板 C，换 B→C
    await svc.registerModel({ modelId: 'C', instructor: '教员丙', position: 47, damping: 0.7 })
    await svc.scheduleReposition({ id: 'rep-bc', from: 'B', to: 'C', position: 47, earliest: 17 })
    // 换板尚未确认：第二轮的 C 片段只能候选
    const { roundId } = await svc.startRound(baseRound([16, 32], { models: ['A', 'C'], plates: ['A', 'C'] }))
    await svc.shiftCamera(1, 11, 41, 'A')
    await svc.shiftCamera(2, 51, 91, 'C')
    await svc.confirmReposition({ id: 'a2', modelId: 'A', position: 22 })
    // C 未确认
    await svc.settleRound(roundId)
    const pending = await svc.requestPair({ id: 'pair-c-pending', pair: ['A', 'C'], wave: 'trial-7' })
    assert.notEqual(pending.status, 'paired')
    // 台架确认换板后，下一轮取得 C 的新可比观测才能配对
    await svc.confirmReposition({ id: 'rep-bc', modelId: 'C', position: 47, from: 'B' })
    await roundWithClips(h, baseRound([32, 48], {
      models: ['A', 'C'], plates: ['A', 'C'], confirms: [['A', 22], ['C', 47]],
    }))
    const ok = await svc.requestPair({ id: 'pair-c-ok', pair: ['A', 'C'], wave: 'trial-7' })
    assert.equal(ok.status, 'paired')
    assert.ok(ok.halves.every(half => half.roundId !== 'round-1' || half.modelId !== 'C'))
  } finally {
    await h.close()
  }
})

test('两班对单口跨窗操作冲突：安排实际停浪、回读、下轮并通知两班', async () => {
  const h = await makeHarness()
  try {
    await h.registerBaseline()
    const svc = h.service
    const { roundId } = await svc.startRound(baseRound([0, 16]))
    const notice = await svc.resolveConflict({
      requestedBy: ['class-1', 'class-2'],
      keepPlan: '保持 B 原位收紧',
      replacePlan: '换 C 缩短回波',
      reason: '两方对下一窗操作冲突',
    })
    assert.equal(svc.state.rounds[roundId].status, 'closed')
    assert.ok(notice.nextEvidence.includes('静默'))
    assert.ok(notice.decision.includes('停浪'))
    // 冲突轮已静默关闭，下一轮可以正常组织
    await roundWithClips(h, baseRound([18, 34]))
    const result = await svc.requestPair({ id: 'after-conflict', pair: ['A', 'B'], wave: 'trial-7' })
    assert.equal(result.status, 'paired')
  } finally {
    await h.close()
  }
})

test('高水位截断的原始段不能拼成完整实验：结论只引用干净子区间', async () => {
  const h = await makeHarness()
  try {
    await h.registerBaseline()
    // 用大幅值强制截断
    await roundWithClips(h, baseRound([0, 18], { options: { periodBias: 0, amplitude: 16 } }))
    const svc = h.service
    const round = svc.state.roundOrder.map(id => svc.state.rounds[id])[0]
    const segment = svc.segmentFor('height-old', round.id, [0, 18])
    assert.ok(segment.clippedRanges.length > 0, '必须确实产生截断')
    const result = await svc.requestPair({ id: 'pair-clip', pair: ['A', 'B'], wave: 'trial-7' })
    if (result.status === 'paired') {
      // 即便能配对，引用的 provenance 也必须把截断范围如实登记，且干净窗不含截断点
      for (const half of result.halves) {
        assert.ok(half.provenance.clippedRanges.length > 0)
      }
    } else {
      assert.ok(result.reasons.some(r => r.includes('波高') || r.includes('观测')))
    }
  } finally {
    await h.close()
  }
})

test('旧波高盒断连后推板本地做完一轮，重连后继续收段且证据不丢不重', async () => {
  const h = await makeHarness()
  try {
    await h.registerBaseline()
    const svc = h.service
    await svc.detach('height-old')
    assert.equal(svc.state.devices['height-old'].online, false)
    assert.equal(svc.state.detachments['height-old'], svc.state.clock)
    const { roundId } = await svc.startRound(baseRound([0, 16]))
    // 断连期间推进：推板本地控制器继续机械执行
    for (let i = 0; i < 5; i++) await h.tick()
    const detachedCount = svc.state.readings['height-old']?.length ?? 0
    assert.equal(detachedCount, 0, '断连期间不应有读数入库')
    assert.ok(svc.field.witness['height-old'].length > 0, '断连证据须进入见证缓存')
    await svc.attach('height-old')
    await svc.shiftCamera(1, 10, 40, 'A')
    await svc.shiftCamera(2, 50, 90, 'B')
    await svc.confirmReposition({ id: 'ra', modelId: 'A', position: 22 })
    await svc.confirmReposition({ id: 'rb', modelId: 'B', position: 47 })
    await svc.settleRound(roundId)
    const readings = svc.state.readings['height-old']
    assert.ok(readings.length > 5, '重连后须恢复收段')
    // 主键唯一：同一 boot/seq/网关不重复
    const keys = readings.map(r => `${r.gateway}/${r.boot}/${r.sequence}`)
    assert.equal(new Set(keys).size, keys.length)
    // 断口被标记，段不跨断口拼接
    assert.ok(readings.some(r => r.gap))
  } finally {
    await h.close()
  }
})

test('备用网关补发的同一 boot/seq 副本被识别，不重复计样', async () => {
  const h = await makeHarness()
  try {
    await h.registerBaseline()
    const svc = h.service
    await svc.detach('height-new')
    const { roundId } = await svc.startRound(baseRound([0, 14]))
    await h.tick(3)
    await svc.attach('height-new')
    await svc.shiftCamera(1, 10, 40, 'A')
    await svc.shiftCamera(2, 50, 90, 'B')
    await svc.confirmReposition({ id: 'a', modelId: 'A', position: 22 })
    await svc.confirmReposition({ id: 'b', modelId: 'B', position: 47 })
    await svc.settleRound(roundId)
    const readings = svc.state.readings['height-new']
    const primaryKeys = new Set(readings.map(r => `${r.boot}/${r.sequence}`))
    // 备用副本若入库会带 duplicate；不会造成同坐标样点翻倍
    const duplicated = readings.filter(r => r.duplicate)
    assert.equal(duplicated.length, 0)
    assert.ok(primaryKeys.size === readings.length)
  } finally {
    await h.close()
  }
})

test('换窗或补拍后可提交下一笔配对请求，旧结论保持不可变', async () => {
  const h = await makeHarness()
  try {
    await h.registerBaseline()
    await roundWithClips(h, baseRound([0, 16]))
    const first = await h.service.requestPair({ id: 'req-1', pair: ['A', 'B'], wave: 'trial-7' })
    await roundWithClips(h, baseRound([16, 32]))
    const second = await h.service.requestPair({ id: 'req-2', pair: ['A', 'B'], wave: 'trial-7' })
    assert.equal(first.status, 'paired')
    assert.equal(second.status, 'paired')
    const report = h.service.lookupReport('req-1')
    assert.equal(report.commonWindow.join(','), first.commonWindow.join(','))
    assert.equal(h.service.state.pairResults.length, 2)
  } finally {
    await h.close()
  }
})

test('先入水模型的真实初始读数基线被保留且不可覆盖', async () => {
  const h = await makeHarness()
  try {
    const svc = h.service
    const baseline = { at: 0, depth: 43, reading: [10, 12, 10], source: '初始读数' }
    await svc.registerModel({ modelId: 'A', instructor: '教员甲', position: 22, damping: 0.3, baseline })
    assert.deepEqual(svc.state.models.A.baseline, baseline)
    await assert.rejects(
      () => svc.registerModel({ modelId: 'A', instructor: '教员甲', position: 22, damping: 0.3, baseline: { tampered: true } }),
      /不可覆盖/)
  } finally {
    await h.close()
  }
})

test('两侧相机换挡后看到的水面面积不同', async () => {
  const h = await makeHarness()
  try {
    await h.registerBaseline()
    const svc = h.service
    const { roundId } = await svc.startRound(baseRound([0, 18]))
    // 推板仍在发浪时换挡：两通道基础视野不同，波浪收缩系数也不同
    const c1 = await svc.shiftCamera(1, 10, 40, 'A')
    const c2 = await svc.shiftCamera(2, 50, 90, 'B')
    const span1 = c1.visible[1] - c1.visible[0]
    const span2 = c2.visible[1] - c2.visible[0]
    assert.notEqual(span1, span2)
    assert.ok(span2 < span1, '下游通道 2 视野应更窄')
    await svc.settleRound(roundId)
  } finally {
    await h.close()
  }
})
