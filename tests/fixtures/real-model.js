'use strict'

// Tests that run on the REAL local model are opt-in (#196158).
//
// They used to run whenever Ollama answered on 127.0.0.1:11434 with the model pulled. iris-hive-001
// has Ollama for real work, so every full `node --test` there — every agent worktree, every CI job
// on the self-hosted runners — loaded a 7.6 GB model onto 4 cores (load 195 on 2026-12-10).
// "The service is reachable" is not consent to use it. Now: nothing touches the model unless
// IRIS_TEST_REAL_MODEL=1 (npm run eval:real-model), and when it does run, the model is asked to
// unload shortly after.

const { create } = require('../../decide/engines/ollama')

const MODEL = process.env.IRIS_DECIDE_MODEL || 'qwen3:4b'
const HOST = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434'
// Each request resets Ollama's timer, so the model stays loaded across a test's calls and unloads
// this long after the last one.
const TEST_KEEP_ALIVE = '15s'

function optedIn (env = process.env) { return env.IRIS_TEST_REAL_MODEL === '1' }

/**
 * Should a real-model test run? Never contacts Ollama unless opted in.
 * @returns {Promise<{run:true, engine:object} | {run:false, reason:string}>}
 */
async function realModel ({ env = process.env, fetchImpl = fetch } = {}) {
  if (!optedIn(env)) {
    return { run: false, reason: `real local model NOT run — opt in with IRIS_TEST_REAL_MODEL=1 (npm run eval:real-model); it loads ${MODEL} into memory` }
  }
  try {
    const r = await fetchImpl(HOST + '/api/tags', { signal: AbortSignal.timeout(2000) })
    if (!(await r.json()).models.some(m => m.name === MODEL)) return { run: false, reason: `IRIS_TEST_REAL_MODEL=1 but Ollama at ${HOST} has no ${MODEL} — NOT run` }
  } catch (e) {
    return { run: false, reason: `IRIS_TEST_REAL_MODEL=1 but Ollama at ${HOST} did not answer (${e.message}) — NOT run` }
  }
  return { run: true, engine: create({ host: HOST, model: MODEL, keepAlive: TEST_KEEP_ALIVE, fetchImpl }) }
}

module.exports = { realModel, optedIn, MODEL, TEST_KEEP_ALIVE }
