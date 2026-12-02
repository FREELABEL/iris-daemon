'use strict'

// Hive inbox delivery on the receiving machine (#194930).
//
// The server now stores every inbox message until this daemon CONFIRMS it, and offers it again
// when a delivery was never confirmed (a dead daemon, a lost result post). So the same task can
// arrive twice. These keep that from writing two inbox rows, and keep "completed" honest: the
// server reports `delivered` to the sender on our word, so we only give it when the message is
// actually in ~/.iris/hive/inbox.

/** Is this task already in the inbox manifest? (A redelivery of a message we saved.) */
function findInManifest (manifestRaw, taskId) {
  if (!taskId || !manifestRaw) return null
  for (const line of String(manifestRaw).split('\n')) {
    if (!line.trim() || !line.includes(taskId)) continue
    try {
      const row = JSON.parse(line)
      if (row && row.task_id === taskId) return row
    } catch { /* not ours to judge */ }
  }
  return null
}

/**
 * The result to report for one inbox message: completed only when it was saved (or already
 * was), failed with the reason otherwise — never "delivered" for a message that is not there.
 */
function inboxResult ({ entry, error, senderName }) {
  if (entry) {
    return { status: 'completed', output: entry.duplicate ? `Already in the inbox (from ${senderName})` : `Message delivered from ${senderName}` }
  }
  return { status: 'failed', error: `Not saved to the Hive inbox: ${error || 'expired before it arrived, or its file could not be fetched'}` }
}

module.exports = { findInManifest, inboxResult }
