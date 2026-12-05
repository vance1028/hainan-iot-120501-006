import { createServer } from 'node:http'

/**
 * 办理服务的本地 HTTP 接口，全部限定 127.0.0.1。
 * 写操作落事件日志；非法请求以 4xx 返回中文原因，不产生半截状态。
 */
export function startApi(service, port = 7400) {
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    try {
      if (req.method === 'GET' && req.url === '/health') {
        return ok(res, { ok: true, clock: service.state.clock })
      }
      if (req.method === 'GET' && req.url.startsWith('/reports/')) {
        const report = service.lookupReport(decodeURIComponent(req.url.split('/').pop()))
        return report ? ok(res, report) : fail(res, 404, '没有该笔配对报告')
      }
      if (req.method !== 'POST') return fail(res, 404, '只提供 POST 办理接口与 GET /health、/reports/:id')
      const body = await readJson(req)
      const url = new URL(req.url, 'http://127.0.0.1')
      const route = url.pathname

      switch (route) {
        case '/clock/advance':
          await service.tick()
          return ok(res, { clock: service.state.clock })

        case '/models': {
          const { modelId, instructor, position, damping, baseline } = body
          if (!modelId || !instructor || !Number.isFinite(position)) {
            return fail(res, 400, 'modelId、instructor、position 必填')
          }
          await service.registerModel({ modelId, instructor, position, damping, baseline })
          return ok(res, service.state.models[modelId])
        }

        case '/rounds': {
          const round = await service.startRound(body)
          return ok(res, round, 201)
        }

        case '/rounds/stop': {
          await service.stopRound(body.roundId)
          return ok(res, service.state.rounds[body.roundId])
        }

        case '/rounds/settle': {
          const round = await service.settleRound(body.roundId)
          return ok(res, round)
        }

        case '/camera/shift': {
          const { channel, firstFrame, lastFrame, plateId } = body
          if (![1, 2].includes(channel)) return fail(res, 400, '相机通道只允许 1 或 2')
          const clip = await service.shiftCamera(channel, firstFrame, lastFrame, plateId)
          return ok(res, clip, 201)
        }

        case '/bench/reposition': {
          const pending = await service.scheduleReposition(body)
          return ok(res, pending, 202)
        }

        case '/bench/confirm': {
          await service.confirmReposition(body)
          return ok(res, { positions: service.state.bench.positions })
        }

        case '/bench/keep': {
          await service.keepBench(body.roundId)
          return ok(res, { kept: [...service.state.bench.keptRounds] })
        }

        case '/conflicts/resolve': {
          const notice = await service.resolveConflict(body)
          return ok(res, notice, 201)
        }

        case '/pairs': {
          const result = await service.requestPair(body)
          return ok(res, result, 201)
        }

        case '/devices/detach':
          await service.detach(body.deviceId)
          return ok(res, service.state.devices[body.deviceId])

        case '/devices/attach':
          await service.attach(body.deviceId)
          return ok(res, service.state.devices[body.deviceId])

        default:
          if (route === '/state') return ok(res, publicState(service))
          return fail(res, 404, '未知办理路径')
      }
    } catch (error) {
      return fail(res, 400, error.message)
    }
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve(server))
  })
}

function publicState(service) {
  const state = service.state
  return {
    clock: state.clock,
    models: state.models,
    bench: { ...state.bench, keptRounds: [...state.bench.keptRounds] },
    rounds: state.rounds,
    roundOrder: state.roundOrder,
    clips: state.clips,
    devices: state.devices,
    pairResults: state.pairResults,
    notices: state.notices,
  }
}

async function readJson(req) {
  let raw = ''
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > 16384) throw new Error('请求体过大')
  }
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error('请求体不是合法 JSON')
  }
}

function ok(res, payload, status = 200) {
  res.writeHead(status).end(JSON.stringify({ ok: true, ...payload }))
}

function fail(res, status, message) {
  res.writeHead(status).end(JSON.stringify({ ok: false, error: message }))
}
