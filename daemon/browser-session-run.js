#!/usr/bin/env node
// Runs one step list in an `iris hive browser session` (#196662 B9 + B13).
//
//   node browser-session-run.js <plan.json>
//
// The plan comes from browser-sessions.prepare() (the executor writes it, owner-only, into the
// task's workspace). Every agent-browser call carries the session's own flags — `--session
// iris-<id> --extension <its folder> --idle-timeout …` — so it can only ever touch that session's
// browser. Lines run in order, in `agent-browser batch` runs; the steps agent-browser does not have
// are done here between those runs:
//
//   group new|add|collapse|expand|list|close …   → the IRIS helper extension (browser-groups-cdp.js)
//   tab list                                      → agent-browser's list, then one marker line with
//                                                    the groups: "{\"iris_hb_groups\":1,…}"
//
// Output is what agent-browser prints plus those lines, so `iris hive browser` reads it the same
// way it reads a one-shot job.

const fs = require('fs')
const { spawn } = require('child_process')
const sessions = require('./browser-sessions')
const { callExtension } = require('./browser-groups-cdp')
const watch = require('./browser-watch')

function abCommand (plan) {
  if (plan.ab_bin) return { cmd: plan.ab_bin, pre: [] }
  return { cmd: process.platform === 'win32' ? 'npx.cmd' : 'npx', pre: ['-y', `agent-browser@${plan.version || 'latest'}`] }
}

/** Run agent-browser with the session's flags. stream=true passes its output through. */
function ab (plan, args, { stream = false } = {}) {
  const { cmd, pre } = abCommand(plan)
  const argv = pre.concat(sessions.sessionFlags(plan)).concat(args)
  return new Promise((resolve) => {
    const child = spawn(cmd, argv, { stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' && !plan.ab_bin, env: process.env })
    let out = ''
    let err = ''
    child.stdout.on('data', d => { out += d; if (stream) process.stdout.write(d) })
    child.stderr.on('data', d => { err += d; if (stream) process.stderr.write(d) })
    child.on('error', e => resolve({ code: 127, out, err: err + e.message }))
    child.on('close', code => resolve({ code: code == null ? 1 : code, out, err }))
  })
}

/** agent-browser's own tab list, as {tabs:[{tabId:'t1', targetId, active, title, url}]}. */
async function tabList (plan) {
  const r = await ab(plan, ['--json', 'tab', 'list'])
  let j = null
  try { j = JSON.parse(r.out.trim().split('\n').filter(Boolean).pop() || '') } catch {}
  const tabs = j && j.data && Array.isArray(j.data.tabs) ? j.data.tabs : null
  if (!tabs) throw new Error(`could not list the tabs: ${(r.err || r.out).trim().slice(0, 200) || `exit ${r.code}`}`)
  return tabs
}

async function cdpUrl (plan) {
  const r = await ab(plan, ['get', 'cdp-url'])
  const url = r.out.trim().split('\n').filter(Boolean).pop() || ''
  if (r.code !== 0 || !url) throw new Error(`could not reach the session browser: ${(r.err || '').trim().slice(0, 200)}`)
  return url
}

/** The extension's groups, with DevTools target ids turned back into agent-browser's tN ids. */
function withTabIds (groups, tabs) {
  const byTarget = new Map(tabs.map(t => [t.targetId, t.tabId]))
  return (groups || []).map(g => ({
    name: g.name,
    color: g.color,
    collapsed: Boolean(g.collapsed),
    tabs: (g.targets || []).map(t => byTarget.get(t)).filter(Boolean)
  }))
}

function marker (groups) {
  return JSON.stringify(JSON.stringify({ iris_hb_groups: 1, groups }))
}

async function groupStep (plan, op, deps) {
  const tabs = await deps.tabList(plan)
  const ext = { verb: op.verb }
  if (op.verb !== 'list') ext.name = op.name
  if (op.color) ext.color = op.color
  if (op.verb === 'new' || op.verb === 'add') {
    if (op.tabs && op.tabs.length) {
      ext.targets = op.tabs.map(id => {
        const t = tabs.find(x => x.tabId === id)
        if (!t) throw new Error(`no open tab ${id} — list them: tab list`)
        return t.targetId
      })
    } else {
      const active = tabs.find(t => t.active)
      if (!active) throw new Error('no active tab to group — name the tabs: group new "<name>" t1 t2')
      ext.targets = [active.targetId]
    }
  }
  const res = await deps.callExtension(await deps.cdpUrl(plan), plan.extension_id, plan.token, ext)
  if (!res || res.ok !== true) throw new Error((res && res.error) || 'the tab-groups helper refused')
  return withTabIds(res.groups, tabs)
}

/** Split the lines into agent-browser runs and the steps this runner does itself. */
function segments (lines) {
  const out = []
  let batch = []
  const flush = () => { if (batch.length) out.push({ kind: 'batch', lines: batch }); batch = [] }
  for (const raw of lines) {
    const line = String(raw || '').trim()
    if (!line) continue
    if (sessions.isGroupLine(line)) { flush(); out.push({ kind: 'group', line }) } else if (/^tab\s+list$/i.test(line)) { flush(); out.push({ kind: 'tabs' }) } else batch.push(line)
  }
  flush()
  return out
}

async function runSteps (plan, deps) {
  for (const seg of segments(plan.lines)) {
    if (seg.kind === 'batch') {
      // #196736: in a watched session every hover and click is announced to the IRIS cursor first.
      const r = plan.watch
        ? { code: await watch.runLines(plan, seg.lines, { ab: deps.ab, sleep: deps.sleep || ((ms) => new Promise(resolve => setTimeout(resolve, ms))) }) }
        : await deps.ab(plan, ['batch'].concat(plan.bail === false ? [] : ['--bail']).concat(seg.lines), { stream: true })
      if (r.code !== 0 && plan.bail !== false) return r.code
      continue
    }
    if (seg.kind === 'tabs') {
      const r = await deps.ab(plan, ['tab', 'list'], { stream: true })
      if (r.code !== 0 && plan.bail !== false) return r.code
      try { deps.out(marker(await groupStep(plan, { verb: 'list' }, deps))) } catch (e) { deps.err(`[groups] ${e.message}`) }
      continue
    }
    const parsed = sessions.parseGroupLine(seg.line)
    try {
      if (parsed.error) throw new Error(parsed.error)
      const groups = await groupStep(plan, parsed.op, deps)
      if (parsed.op.verb !== 'list') deps.out(`✓ group ${parsed.op.verb} "${parsed.op.name}"`)
      deps.out(marker(groups))
    } catch (e) {
      deps.err(`✗ group: ${e.message}`)
      if (plan.bail !== false) return 1
    }
  }
  return 0
}

async function main (planFile, deps = {}) {
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'))
  const d = {
    ab,
    tabList,
    cdpUrl,
    callExtension,
    out: (l) => process.stdout.write(l + '\n'),
    err: (l) => process.stderr.write(l + '\n'),
    ...deps
  }
  const home = plan.home || undefined
  if (plan.op === 'end') {
    const r = await d.ab(plan, ['close'])
    sessions.remove(plan.id, { home })
    d.out(`✓ browser session ${plan.id} ended${r.code === 0 ? '' : ' (its browser had already closed)'}`)
    return 0
  }
  let release
  try {
    release = sessions.acquire(plan.id, { home })
  } catch (e) {
    d.err(`✗ ${e.message}`)
    return 1
  }
  let code = 1
  try {
    code = await runSteps(plan, d)
  } finally {
    release()
    if (plan.op === 'start' && code !== 0) {
      // A session that never opened is not left behind for the sweep.
      await d.ab(plan, ['close'])
      sessions.remove(plan.id, { home })
    } else {
      sessions.touch(plan.id, { home })
    }
  }
  return code
}

if (require.main === module) {
  main(process.argv[2]).then(code => process.exit(code), e => { process.stderr.write(`✗ ${e.message}\n`); process.exit(1) })
}

module.exports = { main, runSteps, segments, groupStep, withTabIds, marker }
