import { createWriteStream } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/**
 * 只追加事件日志 + 内存快照。
 * 证据链全部落在事件上：段、配对结论都是派生状态，任何时候可由日志重建。
 * 用持久写流持续追加，绝不改名覆盖（否则会丢历史证据）。
 */
export class EventStore {
  constructor(logPath, reducer) {
    this.logPath = logPath
    this.reducer = reducer
    this.state = reducer(undefined, { type: 'init' })
    this.seq = 0
    this.writer = null
  }

  async load() {
    try {
      const raw = await readFile(this.logPath, 'utf8')
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue
        const envelope = JSON.parse(line)
        this.state = this.reducer(this.state, envelope.event)
        this.seq = envelope.seq
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    return this.state
  }

  async append(type, payload) {
    const envelope = { seq: ++this.seq, at: this.state.clock, type, event: { type, ...payload } }
    await mkdir(dirname(this.logPath), { recursive: true })
    if (!this.writer) {
      this.writer = createWriteStream(this.logPath, { flags: 'a' })
      await new Promise((resolve, reject) => this.writer.once('open', resolve).once('error', reject))
    }
    await new Promise((resolve, reject) =>
      this.writer.write(JSON.stringify(envelope) + '\n', err => err ? reject(err) : resolve()))
    this.state = this.reducer(this.state, envelope.event)
    return envelope
  }

  snapshot() {
    return this.state
  }

  async close() {
    if (!this.writer) return
    await new Promise((resolve, reject) => this.writer.end(err => err ? reject(err) : resolve()))
    this.writer = null
  }
}
