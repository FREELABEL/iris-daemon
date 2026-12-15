#!/usr/bin/env node
// Runs one `iris hive browser … --watch` job (#196736): the lines in the visible IRIS browser,
// with the IRIS cursor announced before every hover and click. See browser-watch.js.
//
//   node browser-watch-run.js <plan.json>
//
// Output is what agent-browser prints, so `iris hive browser` reads it the same way it reads a
// headless job.

const fs = require('fs')
const { spawn } = require('child_process')
const watch = require('./browser-watch')

function abCommand (plan) {
  if (plan.ab_bin) return { cmd: plan.ab_bin, pre: [] }
  return { cmd: process.platform === 'win32' ? 'npx.cmd' : 'npx', pre: ['-y', `agent-browser@${plan.version || 'latest'}`] }
}

/** Run agent-browser with the watch session's flags. stream=true passes its output through. */
function ab (plan, args, { stream = false } = {}) {
  const { cmd, pre } = abCommand(plan)
  const argv = pre.concat(watch.watchFlags(plan)).concat(args)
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

async function main (planFile, deps = {}) {
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'))
  const d = { ab, sleep: (ms) => new Promise(r => setTimeout(r, ms)), ...deps }
  return watch.runLines(plan, plan.lines || [], d)
}

if (require.main === module) {
  main(process.argv[2]).then(code => process.exit(code), e => { process.stderr.write(`✗ ${e.message}\n`); process.exit(1) })
}

module.exports = { main, ab, abCommand }
