'use strict'

// Files that came with an agent job (#198108).
//
// The sender delivered each one to this machine's Hive inbox first (sealed, like any `iris hive
// send`), and the job names those deliveries: config.sent_files = [{ task_id, name }]. The agent may
// only read inside its own workspace, so they are copied there before it starts.
//
// Only files the inbox recorded as arrived are copied, looked up by delivery id. A name or a path
// from the job never chooses what is read from this disk.
const fs = require('fs')
const path = require('path')
const { findInManifest } = require('./hive-inbox-delivery')
const store = require('./hive-inbox-store')

const MAX_FILES = 10

function safeName (name) {
  // eslint-disable-next-line no-control-regex
  const base = String(name || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
  return base.replace(/^[.\s-]+/, '').trim().slice(-120) || 'file'
}

/**
 * Copy the job's files into `workspaceDir`. Returns the names written.
 * Throws with a sentence for the sender when one is not here: an agent that starts without its
 * file answers about nothing.
 */
function placeSentFiles (task, workspaceDir, { inboxDir = store.inboxDir() } = {}) {
  const wanted = task && task.config && Array.isArray(task.config.sent_files) ? task.config.sent_files : []
  if (wanted.length === 0) return []
  if (wanted.length > MAX_FILES) throw new Error(`Only ${MAX_FILES} files can come with one job`)
  const manifest = store.manifestPath(inboxDir)
  const raw = fs.existsSync(manifest) ? fs.readFileSync(manifest, 'utf8') : ''
  return wanted.map((item) => {
    const name = safeName(item && item.name)
    const row = findInManifest(raw, item && typeof item.task_id === 'string' ? item.task_id : null)
    const from = row && row.type === 'file' && row.file ? path.join(inboxDir, path.basename(row.file)) : null
    if (!from || !fs.existsSync(from) || !fs.lstatSync(from).isFile()) {
      throw new Error(`${name} did not arrive on this computer`)
    }
    // COPYFILE_EXCL: a job never replaces something already in the workspace.
    fs.copyFileSync(from, path.join(workspaceDir, name), fs.constants.COPYFILE_EXCL)
    return name
  })
}

module.exports = { placeSentFiles, safeName, MAX_FILES }
