// #196064: a hive IRIS machine reports ITS OWN CPU and memory, not its host's.
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { readCgroupLimits, cgroupCpuPercent, ResourceMonitor } = require('../daemon/resource-monitor')

const files = (o) => (f) => { const k = f.split('/').pop(); if (!(k in o)) throw new Error('ENOENT ' + f); return o[k] }

describe('readCgroupLimits', () => {
  it('reads a 1-CPU quota, usage and a memory limit (the real phi-sandbox shape)', () => {
    const r = readCgroupLimits({ read: files({ 'cpu.max': '100000 100000\n', 'cpu.stat': 'usage_usec 1031743272\nuser_usec 1\n', 'memory.max': '2147483648\n', 'memory.current': '742000000\n' }) })
    assert.deepEqual(r, { cpuLimitCores: 1, usageUsec: 1031743272, memMax: 2147483648, memCurrent: 742000000 })
  })
  it('is null with no quota, so an ordinary host is unchanged', () => {
    assert.equal(readCgroupLimits({ read: files({ 'cpu.max': 'max 100000\n', 'cpu.stat': 'usage_usec 5\n' }) }), null)
    assert.equal(readCgroupLimits({ read: files({}) }), null)
  })
  it('handles a CPU quota with no memory limit', () => {
    const r = readCgroupLimits({ read: files({ 'cpu.max': '200000 100000', 'cpu.stat': 'usage_usec 10', 'memory.max': 'max' }) })
    assert.equal(r.cpuLimitCores, 2); assert.equal(r.memMax, null)
  })
})

describe('cgroupCpuPercent', () => {
  it('matches the measured case: 0.29 s used in 5 s on a 1-CPU quota is ~6%', () => {
    const p = cgroupCpuPercent({ usageUsec: 1031743272, wallUsec: 0 }, { usageUsec: 1032033633, wallUsec: 5_000_000 }, 1)
    assert.equal(p.pct, 6); assert.equal(p.window, 'interval')
  })
  it('scales by the quota, clamps to 0-100, and reports 0 on the first sample', () => {
    assert.equal(cgroupCpuPercent({ usageUsec: 0, wallUsec: 0 }, { usageUsec: 1_000_000, wallUsec: 1_000_000 }, 2).pct, 50)
    assert.equal(cgroupCpuPercent({ usageUsec: 0, wallUsec: 0 }, { usageUsec: 9_000_000, wallUsec: 1_000_000 }, 1).pct, 100)
    assert.deepEqual(cgroupCpuPercent(null, { usageUsec: 1, wallUsec: 1 }, 1), { pct: 0, window: 'first' })
  })
})

describe('ResourceMonitor inside a hive machine', () => {
  it('reports the container\'s own idle CPU and memory, whatever the host is doing', async () => {
    let usage = 1_000_000_000
    const m = new ResourceMonitor({ readCgroup: () => ({ cpuLimitCores: 1, usageUsec: usage, memMax: 2147483648, memCurrent: 536870912 }) })
    m._poll(); usage += 50_000 // ~ +50 ms of CPU
    await new Promise((r) => setTimeout(r, 1000))
    m._poll()
    const c = m.getCapacity()
    assert.ok(c.cpu_pct <= 10, `container is near idle (got ${c.cpu_pct}%)`)
    assert.equal(c.level, 'idle')
    assert.equal(c.cpu_cores, 1)
    assert.equal(c.total_mem_mb, 2048); assert.equal(c.free_mem_mb, 1536)
  })
  it('still reports busy when the container itself is saturating its quota', async () => {
    let usage = 0
    const m = new ResourceMonitor({ readCgroup: () => ({ cpuLimitCores: 1, usageUsec: usage, memMax: null, memCurrent: 0 }) })
    m._poll(); usage += 2_000_000 // more than the wall time: pinned at the quota
    await new Promise((r) => setTimeout(r, 1000))
    m._poll()
    assert.equal(m.getCapacity().cpu_pct, 100)
    assert.notEqual(m.getCapacity().level, 'idle')
  })
  it('on an ordinary host (no quota) behaves exactly as before', () => {
    const m = new ResourceMonitor({ readCgroup: () => null })
    m._poll()
    assert.ok(m.getCapacity().cpu_cores >= 1)
  })
})
