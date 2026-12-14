// IRIS tab groups — service worker (#196662 B13). See groups-core.js for what this is and why.
// token.js is written per session by the daemon (daemon/browser-sessions.js) and sets
// self.IRIS_SESSION_TOKEN. Without it every call is refused.
try { importScripts('token.js') } catch (e) { self.IRIS_SESSION_TOKEN = '' }
importScripts('groups-core.js')
self.irisGroups = self.IrisGroups.entry(self.IRIS_SESSION_TOKEN, self.IrisGroups.core(chrome))

// STAY REACHABLE. Chrome stops an idle extension worker after ~30 s, and a stopped worker has no
// DevTools target to call — measured on Chrome 154: gone 50 s after start. Calling an extension
// API resets the idle timer (Chrome 110+), so a 20 s tick keeps it up for the life of the session
// browser (which itself closes when the session goes idle); the alarm restarts it if it was
// stopped anyway, so the runner never waits more than ~30 s.
setInterval(() => { chrome.runtime.getPlatformInfo(() => {}) }, 20000)
chrome.alarms.create('iris-keepalive', { periodInMinutes: 0.5 })
chrome.alarms.onAlarm.addListener(() => {})
