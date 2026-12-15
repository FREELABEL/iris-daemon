// IRIS watch mode — every tab IRIS opens goes into one purple "IRIS" tab group (#196736).
//
// Loaded by iris-sw.js only when the daemon staged the extension for `--watch` (watch.js sets
// self.IRIS_WATCH). Tabs a person or a step already put in another group are left where they are;
// pinned tabs too. A stray blank New Tab next to real pages is closed, so the window shows only
// what IRIS is doing.
//
// Written to run both as a service-worker script (importScripts) and under Node for the tests.

;(function (root) {
  const TITLE = 'IRIS'
  const COLOR = 'purple'
  const isNewTab = (t) => /^chrome:\/\/newtab/.test(t.url || t.pendingUrl || '')

  function autoGroup (chrome) {
    let busy = false
    return async function groupAll () {
      if (busy) return
      busy = true
      try {
        const wins = await chrome.windows.getAll({ windowTypes: ['normal'], populate: true })
        for (const w of wins) {
          const tabs = w.tabs || []
          const real = tabs.filter(t => !isNewTab(t))
          if (real.length) {
            const blank = tabs.filter(t => isNewTab(t) && !t.active).map(t => t.id)
            if (blank.length) await chrome.tabs.remove(blank)
          }
          const loose = (real.length ? real : tabs).filter(t => t.groupId === -1 && !t.pinned).map(t => t.id)
          if (!loose.length) continue
          const existing = (await chrome.tabGroups.query({ windowId: w.id, title: TITLE }))[0]
          const gid = await chrome.tabs.group(existing ? { groupId: existing.id, tabIds: loose } : { tabIds: loose, createProperties: { windowId: w.id } })
          await chrome.tabGroups.update(gid, { title: TITLE, color: COLOR, collapsed: false })
        }
      } catch (e) {
        console.warn('IRIS tab group', e)
      } finally {
        busy = false
      }
    }
  }

  /** Wire the listeners: a new or finished-loading tab joins the group. */
  function install (chrome, setTimer = setTimeout) {
    const groupAll = autoGroup(chrome)
    chrome.runtime.onStartup.addListener(groupAll)
    chrome.runtime.onInstalled.addListener(groupAll)
    chrome.tabs.onCreated.addListener(() => setTimer(groupAll, 300))
    chrome.tabs.onUpdated.addListener((id, info) => { if (info && info.status === 'complete') groupAll() })
    setTimer(groupAll, 500)
    return groupAll
  }

  const api = { TITLE, COLOR, autoGroup, install }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.IrisWatchGroups = api
})(typeof self !== 'undefined' ? self : this)
