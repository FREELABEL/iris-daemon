// IRIS tab groups — the extension's logic (#196662 B13).
//
// Chrome exposes tab groups only to extensions (chrome.tabGroups); CDP has no tab-group domain
// (checked on Chrome 154, 58 domains). So this file runs inside a small MV3 extension that the
// daemon loads into ITS OWN automation browser for an `iris hive browser session` — never into the
// person's everyday Chrome.
//
// HOW IT IS REACHED. Not over the network: the extension opens no port, has no content scripts,
// no externally_connectable, no web-accessible resources and no message listeners, so no web page
// can talk to it. The daemon's session runner attaches to THIS extension's service worker over the
// browser's own DevTools connection (127.0.0.1, already the way agent-browser drives the browser)
// and calls `irisGroups(token, op)` there. The token is a random value made for this one session,
// written next to this file as token.js when the session starts; a call without it is refused, so
// even another DevTools client that found the worker cannot drive the groups of a session it did
// not start.
//
// Tabs are named by their DevTools target id (what agent-browser's `tab list --json` gives each
// tN), mapped to Chrome's tab ids through chrome.debugger.getTargets() — which lists targets
// without attaching to any of them.
//
// Written to run both as a service-worker script (importScripts) and under Node for the tests.

;(function (root) {
  const COLORS = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange']
  const MAX_NAME = 80

  /** Same length, every character compared: no early exit on the first difference. */
  function tokenMatches (expected, given) {
    if (typeof expected !== 'string' || typeof given !== 'string') return false
    if (expected.length < 32 || expected.length !== given.length) return false
    let diff = 0
    for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i)
    return diff === 0
  }

  function cleanName (name) {
    const n = String(name == null ? '' : name).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
    if (!n) throw new Error('a group needs a name')
    if (n.length > MAX_NAME) throw new Error(`a group name is at most ${MAX_NAME} characters`)
    return n
  }

  function core (chrome) {
    async function targetMap () {
      const targets = await chrome.debugger.getTargets()
      const byTarget = new Map()
      const byTab = new Map()
      for (const t of targets) {
        if (t.type !== 'page' || typeof t.tabId !== 'number') continue
        byTarget.set(t.id, t.tabId)
        byTab.set(t.tabId, t.id)
      }
      return { byTarget, byTab }
    }

    async function findGroup (name) {
      const groups = await chrome.tabGroups.query({})
      return groups.find(g => (g.title || '') === name) || null
    }

    async function tabIdsFor (targets, map) {
      const ids = []
      for (const t of targets || []) {
        const id = map.byTarget.get(t)
        if (id === undefined) throw new Error(`no open tab ${t}`)
        ids.push(id)
      }
      return ids
    }

    async function list () {
      const map = await targetMap()
      const groups = await chrome.tabGroups.query({})
      const out = []
      for (const g of groups) {
        const tabs = await chrome.tabs.query({ groupId: g.id })
        out.push({
          name: g.title || '',
          color: g.color,
          collapsed: Boolean(g.collapsed),
          targets: tabs.map(t => map.byTab.get(t.id)).filter(Boolean)
        })
      }
      return out
    }

    async function run (op) {
      const verb = op && op.verb
      if (verb === 'list') return { groups: await list() }
      const name = cleanName(op && op.name)
      const map = await targetMap()
      const existing = await findGroup(name)

      if (verb === 'new') {
        if (existing) throw new Error(`there is already a group "${name}" — add to it: group add "${name}" <tab ids>`)
        const color = op.color == null ? null : String(op.color).toLowerCase()
        if (color !== null && !COLORS.includes(color)) throw new Error(`"${op.color}" is not a group color (${COLORS.join(', ')})`)
        const tabIds = await tabIdsFor(op.targets, map)
        if (!tabIds.length) throw new Error('a new group needs at least one tab')
        const groupId = await chrome.tabs.group({ tabIds })
        await chrome.tabGroups.update(groupId, { title: name, ...(color ? { color } : {}) })
        return { groups: await list() }
      }
      if (!existing) throw new Error(`no group named "${name}" — see: group list`)
      if (verb === 'add') {
        const tabIds = await tabIdsFor(op.targets, map)
        if (!tabIds.length) throw new Error('name the tabs to add')
        await chrome.tabs.group({ groupId: existing.id, tabIds })
      } else if (verb === 'collapse' || verb === 'expand') {
        await chrome.tabGroups.update(existing.id, { collapsed: verb === 'collapse' })
      } else if (verb === 'close') {
        const tabs = await chrome.tabs.query({ groupId: existing.id })
        if (tabs.length) await chrome.tabs.remove(tabs.map(t => t.id))
      } else {
        throw new Error(`unknown group step "${verb}"`)
      }
      return { groups: await list() }
    }

    return { run, list }
  }

  /** The one function the daemon calls. Everything else in the extension is unreachable. */
  function entry (expectedToken, groups) {
    return async function irisGroups (token, op) {
      if (!tokenMatches(expectedToken, token)) return { ok: false, error: 'refused: wrong or missing session token' }
      try {
        return { ok: true, ...(await groups.run(op)) }
      } catch (e) {
        return { ok: false, error: e && e.message ? e.message : String(e) }
      }
    }
  }

  const api = { COLORS, MAX_NAME, tokenMatches, cleanName, core, entry }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.IrisGroups = api
})(typeof self !== 'undefined' ? self : this)
