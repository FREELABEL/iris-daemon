/**
 * Reading Instagram comments out of the data Instagram's own pages load (#196665).
 *
 * The private web API (/api/v1/users/web_profile_info, /api/v1/media/<id>/comments) now answers
 * 404 with a logged-out page, so these read the JSON embedded in the profile and post pages and
 * the GraphQL responses they fetch. Pure: no browser, no network — unit-tested on fixtures.
 */

/** Every object under `root`, with the dotted path that led to it. */
function * nodes (root, path = '') {
  const stack = [[root, path]]
  while (stack.length) {
    const [o, p] = stack.pop()
    if (!o || typeof o !== 'object') continue
    if (Array.isArray(o)) { for (const x of o) stack.push([x, p]); continue }
    yield [o, p]
    for (const k of Object.keys(o)) stack.push([o[k], p + '.' + k])
  }
}

/** Posts on the page: code → { comments, at, owner }. A post seen twice keeps the larger count. */
function postsFrom (payloads) {
  const out = {}
  for (const root of payloads) {
    for (const [o] of nodes(root)) {
      if (typeof o.code !== 'string' || typeof o.comment_count !== 'number') continue
      const owner = (o.owner && o.owner.username) || (o.user && o.user.username) || null
      const prev = out[o.code]
      if (!prev || o.comment_count > prev.comments) {
        out[o.code] = { comments: o.comment_count, at: Number(o.taken_at || 0) || null, owner: prev && prev.owner ? prev.owner : owner }
      }
    }
  }
  return out
}

/**
 * Comments in the page data, minus ours: { id, handle, text, at }. A comment is an object reached
 * through a key that says "comment", with text, an author and a time. A post's CAPTION has the same
 * shape but is not under a comment key, so it is never read as a comment.
 */
function commentsFrom (payloads, own) {
  const me = String(own || '').replace(/^@/, '').toLowerCase()
  const seen = new Map()
  for (const root of payloads) {
    for (const [o, p] of nodes(root)) {
      const u = o.user || o.owner
      const id = String(o.pk || o.id || '')
      if (!/comment/i.test(p) || typeof o.text !== 'string' || !u || !u.username || !id) continue
      const at = Number(o.created_at || o.created_at_utc || 0)
      if (!at || String(u.username).toLowerCase() === me || seen.has(id)) continue
      seen.set(id, { id, handle: String(u.username), text: o.text, at })
    }
  }
  return [...seen.values()].sort((a, b) => a.at - b.at)
}

module.exports = { postsFrom, commentsFrom }
