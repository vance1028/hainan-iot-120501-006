/**
 * 班次虚拟时钟，单位为班次秒。所有领域事件都带这个参考时刻，
 * 与设备本机回绕 tick 严格分开（设备 tick 带 clock.errorSeconds 误差）。
 */
export class VirtualClock {
  constructor(start = 0) {
    this.now = start
  }

  advance(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) {
      throw new Error('时钟只能向前推进正数秒')
    }
    this.now += seconds
    return this.now
  }
}
