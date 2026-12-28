/**
 * Daemon — Sovereign compute node orchestrator.
 *
 * Lifecycle: start → authenticate → subscribe → listen → execute → report
 *
 * This is Pattern 2 from Browser Use's architecture, adapted for sovereign
 * infrastructure. Browser Use isolates agents because they run untrusted
 * code on THEIR servers. We isolate credentials because users run THEIR OWN
 * code on THEIR OWN hardware.
 *
 * Key principle: the node never holds cloud API keys. Local Ollama calls
 * go direct (sovereign). Cloud LLM calls route through iris-api (proxied).
 * The hub holds credentials. The node holds compute. Each scales independently.
 *
 * "Avoid what is strong, strike at what is weak." The giants are strong at
 * centralized compute. They are weak at distributed edge orchestration.
 * This daemon IS that edge orchestration.
 *
 * A2A: Exposes HTTP on A2A_PORT (default 3200) for peer-to-peer data flow
 * without routing through the hub — Machine A scrapes, Machine B enriches.
 */

const { shouldPollPending } = require('./pending-poll')
const remoteAccess = require('./remote-access')
const { CloudClient } = require('./cloud-client')
const { PusherClient } = require('./pusher-client')
const { SessionStreamer } = require('./session-stream')
const { TaskExecutor } = require('./task-executor')
const { decide, isExpiredRefusal, KeyLedger } = require('./delivery-contract')
const { Heartbeat } = require('./heartbeat')
const { probePermissions } = require('./permission-probe')
const { tmuxPolicy } = require('./tmux-manager')
const { detectTailscaleIp } = require('./tailscale-address')
const { healNodeKey, pickUpNodeKey, isRejectedKey } = require('./node-key-heal')
const { NodeAccess, SYNC_MS: ACCESS_SYNC_MS } = require('./node-access')
const { MachineKeyClaimer, mentionsInvalidMachineKey } = require('../lib/machine-key')
const { deriveSessionStatus, sessionActivity, sessionReportFields, SESSIONS_PER_PROVIDER_LIMIT } = require('./session-status')
const { sessionLabel } = require('./session-label')
const { LoopLiveness } = require('./loop-liveness')
const { WorkspaceManager } = require('./workspace-manager')
const { isPhiTask } = require('../lib/phi-task')
const { writeFileAtomic } = require('../lib/atomic-write')
const { ENDED_STATUSES, endedAtAccept, reportInterrupted } = require('./task-stop')
const mailCompose = require('../lib/mail-compose')
const { ResourceMonitor } = require('./resource-monitor')
const { detectProfile, getCachedProfile } = require('./hardware-profile')
const { LocalModelReporter, resolveLocalLlmConfig } = require('./local-llm')
const { InferenceEndpoint } = require('./inference-endpoint')
const { TunnelKeepAlive } = require('./tunnel-keepalive')
const { PhoneEndpoint, readSettings: readPhoneSettings } = require('./phone-endpoint')
const { PhoneDefault } = require('./phone-default')
const { MeshLlmSupervisor } = require('./mesh-llm-supervisor')
const { startDeviceProbe, getDeviceReport } = require('./device-capabilities')
const { IrisA2AExecutor, buildAgentCard } = require('./a2a-executor')
const { runScript, clampTimeout } = require('./script-runner')
const { tccFixOneLine } = require('./tcc-notice')
const { cliBootstrapCommand, cliBootstrapEnv, redact } = require('./cli-bootstrap')
const { ensureChromiumInstalled, chromiumInstalled } = require('../lib/playwright-setup')
const { execSync, spawn } = require('child_process')
const fs = require('fs')
const path = require('path')
const os = require('os')

const IRIS_DIR = path.join(os.homedir(), '.iris')
const STATUS_FILE = path.join(IRIS_DIR, 'status.json')
const CONFIG_FILE = path.join(IRIS_DIR, 'config.json')

// The heartbeat's version fields (#191614). Never throws: a broken manifest reads "unknown".
function versionFields () {
  let pkg = 'unknown'
  try { pkg = require('../package.json').version || 'unknown' } catch { /* unknown */ }
  try {
    const vm = require('../lib/version-manifest')
    const r = vm.running().report()
    return { daemon_version: vm.versionString(pkg, r), daemon_commit: r.daemon_commit, daemon_drift: r.daemon_drift }
  } catch {
    return { daemon_version: pkg, daemon_commit: 'unknown', daemon_drift: 'unknown' }
  }
}

class Daemon {
  constructor (config) {
    this.config = config
    this.running = false
    this.nodeId = null
    this.nodeName = process.env.NODE_NAME || os.hostname() || 'unnamed'
    this.externalApp = config.externalApp || null // bridge express app (embedded mode)

    this.cloud = new CloudClient(config.apiUrl, config.apiKey, config.apiUrlFallback)
    this.workspaces = new WorkspaceManager(config.dataDir)
    this.executor = new TaskExecutor(this.cloud, this.workspaces)
    // computer_use (#187922) checks the node's own pause between desktop steps, not only at pickup.
    this.executor.isNodePaused = () => this.paused === true

    // The delivery contract, node side (#187568): ran-once per key, never started late.
    this.keyLedger = new KeyLedger()
    this._keyByTask = new Map() // taskId → idempotency_key, for tasks running here
    // Tasks started here and not yet reported on, kept on disk (#191560): a daemon that dies
    // mid-task cannot report on the way out, so the next one does it at startup.
    this.inflight = new (require('./task-stop').InflightLedger)()
    this.cloud.onResultSubmitted = (taskId, result) => {
      if (this.inflight) this.inflight.remove(taskId)
      const key = this._keyByTask.get(taskId)
      if (!key) return
      this._keyByTask.delete(taskId)
      this.keyLedger.finish(key, taskId, result)
    }
    // Override fl-api path if explicitly provided
    if (config.flApiPath) {
      this.executor.flApiPath = config.flApiPath
    }
    this.pusher = null
    this.heartbeat = null
    this.a2aServer = null
    this.resourceMonitor = null
    this.hardwareProfile = null
    this.scheduleRegistry = null
    this.ingestBuffer = [] // received A2A payloads
    this.pendingTaskIds = new Set() // tasks received via Pusher but not yet in executor.runningTasks
    this.recentlyRejectedTasks = new Map() // taskId → timestamp (prevents heartbeat doom loops)
    this.recentlySeenTasks = new Map() // taskId → timestamp (dedup duplicate Pusher events)
    this._browserTaskLock = false // mutex: only one browser task at a time

    // Mesh networking (offline/LAN peer-to-peer)
    this.meshDiscovery = null
    this.meshRegistry = null
    this.meshAuth = null
    this.meshDispatch = null
    this.meshChat = null
    this.meshEnergy = null

    // Pause state — loaded from config, toggled via CLI/signal/endpoint
    this.paused = false
    this.pauseReason = null // 'manual' | 'battery' | null
    this._loadPauseState()
  }

  /**
   * Keep the advertised permission map fresh (S1.2).
   *
   * A FAILED probe never clears a previous good answer into a false negative — it leaves the
   * last measurement standing, timestamped, so staleness is visible rather than invented.
   */
  async _refreshPermissions () {
    try {
      const probed = await probePermissions()
      const first = !this._permissions
      this._permissions = probed
      // Warm only once the probe has actually told us there is a runtime — warming on a
      // guess is a few hundred megabytes of pointless traffic on a machine that cannot use it.
      if (first) this._warmSandboxImages()
      console.log(`[daemon] permissions: ${Object.entries(probed).map(([k, v]) => `${k}=${v.available}`).join(' ')}`)
    } catch (e) {
      console.warn(`[daemon] permission probe failed, keeping last known: ${e && e.message}`)
    }
  }

  /**
   * S2.4 — pull the sandbox images once, in the background, if this node can use them.
   *
   * Fire-and-forget on purpose: a node must never wait on a registry to come online, and a
   * failed pull is a slower first run, not a broken daemon.
   */
  _warmSandboxImages () {
    try {
      const { planWarmup } = require('./sandbox')
      const plan = planWarmup(this._permissions && this._permissions.isolation)
      if (!plan.shouldWarm) {
        console.log(`[daemon] sandbox warmup skipped — ${plan.reason}`)
        return
      }
      const { spawn } = require('child_process')
      for (const image of plan.images) {
        const p = spawn('docker', ['pull', image], { stdio: 'ignore', detached: true })
        p.on('error', (e) => console.warn(`[daemon] sandbox warmup: ${image} failed — ${e.message}`))
        p.unref()
      }
      console.log(`[daemon] sandbox warmup: pulling ${plan.images.length} image(s)`)
    } catch (e) {
      console.warn(`[daemon] sandbox warmup failed: ${e && e.message}`)
    }
  }

  /**
   * Encrypted vaults: (1) once, seal PHI task dirs that #187918 kept as plaintext before vaults
   * existed (encrypt → verify → delete; failures stay put); (2) daily, crypto-shred PHI working
   * copies older than HIVE_PHI_RETENTION_DAYS (default 30) and send a counts-only audit event.
   * Started after registration so the node id is known and the audit post can authenticate.
   */
  _startVaultMaintenance () {
    if (this._vaultTimer) return
    const phiVault = require('../lib/phi-vault')
    const running = (id) => !!(this.executor && this.executor.runningTasks && this.executor.runningTasks.has(id))
    const tasksDir = this.workspaces && this.workspaces.tasksDir
    if (tasksDir) {
      phiVault.migratePlain(tasksDir, { nodeId: this.nodeId, running })
        .then(r => { if (r.tasks) console.log(`[vaults] migrated ${r.tasks} plaintext PHI task dir(s) into vault phi-migrated: ${r.absorbed} file(s), ${r.bytes} bytes${r.failed ? `, ${r.failed} left in place` : ''}`) })
        .catch(e => console.warn(`[vaults] plaintext PHI migration failed (${e.message}) — nothing was deleted`))
    }
    const sweep = () => phiVault.retentionSweep({ cloud: this.cloud })
      .then(rows => { for (const r of rows) console.log(`[vaults] retention: shredded ${r.files} object(s), ${r.bytes} bytes older than ${r.retention_days}d in vault ${r.vault}`) })
      .catch(e => console.warn(`[vaults] retention sweep failed: ${e.message}`))
    const first = setTimeout(sweep, 5 * 60 * 1000)
    if (first.unref) first.unref()
    this._vaultTimer = setInterval(sweep, 24 * 60 * 60 * 1000)
    if (this._vaultTimer.unref) this._vaultTimer.unref()
  }

  _startPermissionProbe () {
    const FIFTEEN_MINUTES = 15 * 60 * 1000
    this._refreshPermissions()
    this._permissionTimer = setInterval(() => this._refreshPermissions(), FIFTEEN_MINUTES)
    if (this._permissionTimer.unref) this._permissionTimer.unref()
  }

  async start () {
    console.log('[daemon] Starting...')
    this._startPermissionProbe()

    // Step 0: Clean up stale status from previous run
    try {
      if (fs.existsSync(STATUS_FILE)) {
        const oldStatus = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf-8'))
        if (oldStatus.status === 'active' && oldStatus.pid) {
          // Check if the old PID is still alive
          // We hold the IPC socket by now, so a different live daemon here has lost its own —
          // nothing else can find or stop it. This line used to promise "will replace" and do
          // nothing; the survivor kept heartbeating as this node (#188006).
          const { stopStaleDaemon } = require('./stale-daemon')
          const outcome = await stopStaleDaemon(oldStatus.pid)
          if (outcome === 'terminated' || outcome === 'killed') {
            console.warn(`[daemon] Stopped a previous daemon (PID ${oldStatus.pid}) that had lost its socket — ${outcome}`)
          } else if (outcome === 'survived') {
            console.error(`[daemon] Previous daemon (PID ${oldStatus.pid}) survived SIGKILL — two daemons may be running`)
          } else if (outcome === 'not-running') {
            console.log(`[daemon] Cleaning up stale status (PID ${oldStatus.pid} is dead)`)
          }
        }
      }
    } catch { /* status file missing or corrupted — fine */ }

    // Step 0a: Verify tmux — REQUIRED only on platforms that have it (#184726).
    //
    // This used to exit(1) on any platform, which made every Windows machine a permanently dead
    // node: installed, registered, reporting "Hive daemon starting", gone seconds later. tmux is
    // an optional accelerator (task-executor falls back to direct spawn), so a node without it is
    // degraded, not broken.
    const tmux = tmuxPolicy()
    try {
      this.executor.tmux.verify()
      // Clean up stale sessions from previous daemon runs
      this.executor.tmux.cleanupAll()
    } catch (tmuxErr) {
      if (!tmux.required) {
        console.warn(`[daemon] ${tmux.note || 'tmux unavailable'}`)
        console.warn('[daemon] Session persistence and panes are off; everything else works.')
      } else {
        console.error(`[daemon] tmux verification failed: ${tmuxErr.message}`)
        console.error(`[daemon] Install tmux: ${tmux.install}`)
        console.error('[daemon] Or set IRIS_NO_TMUX=1 to run without session persistence')
        process.exit(1)
      }
    }

    // Step 0b: Start tmux zombie cleanup sweep (every 10 min)
    // Guard against double-creation: start() may be re-invoked by the cloud
    // auth retry loop in daemon.js (this step runs before the auth that fails),
    // and we must not leak a second interval on each retry.
    if (this.executor.tmux.available && !this._tmuxCleanupInterval) {
      this._tmuxCleanupInterval = setInterval(() => {
        this.executor.tmux.cleanupZombies()
        this.executor.tmux.rotateLogs()
        this.executor.tmux._rotateLedger()
      }, 10 * 60 * 1000)
    }

    // Step 0b2: Worktree sweep (#188702) — remove agent worktrees that lose nothing (clean, fully
    // pushed, idle 3+ days, nothing running in them); count the rest for the heartbeat. Off with
    // IRIS_WORKTREE_SWEEP=0. Guarded like the tmux sweep against start() re-entry.
    if (process.env.IRIS_WORKTREE_SWEEP !== '0' && !this._worktreeSweepInterval) {
      const runSweep = () => require('../lib/worktree-sweep').sweep()
        .then((r) => { this._worktreeReport = r })
        .catch((e) => console.warn(`[worktrees] sweep failed: ${e.message}`))
      this._worktreeSweepTimeout = setTimeout(runSweep, 10 * 60 * 1000)
      this._worktreeSweepInterval = setInterval(runSweep, 6 * 60 * 60 * 1000)
      if (typeof this._worktreeSweepTimeout.unref === 'function') this._worktreeSweepTimeout.unref()
    }

    // Step 0b3: Atlas background sync (#189972) — keep opted-in local copies of datasets
    // (`iris atlas:datasets sync <slug> --background on`) in step every IRIS_ATLAS_SYNC_SECONDS
    // (default 300). Runs the CLI's own sync; never overlaps itself. Off with IRIS_ATLAS_SYNC=0.
    if (process.env.IRIS_ATLAS_SYNC !== '0' && !this._atlasSyncInterval) {
      const every = Math.max(60, Number(process.env.IRIS_ATLAS_SYNC_SECONDS) || 300) * 1000
      const runAtlasSync = () => {
        if (this._atlasSyncRunning) return
        this._atlasSyncRunning = true
        require('../lib/atlas-sync').runOnce()
          .then((r) => {
            if (r.datasets.length || r.skipped) this._atlasSyncReport = r
            for (const d of r.datasets) {
              console.log(d.ok
                ? `[atlas-sync] ${d.slug}: pulled ${d.pulled}, pushed ${d.pushed}${d.conflicts ? `, ${d.conflicts} conflict(s)` : ''}${d.refused ? `, ${d.refused} refused` : ''}`
                : `[atlas-sync] ${d.slug}: FAILED — ${d.error}`)
            }
          })
          .catch((e) => console.warn(`[atlas-sync] run failed: ${e.message}`))
          .finally(() => { this._atlasSyncRunning = false })
      }
      this._atlasSyncTimeout = setTimeout(runAtlasSync, 60 * 1000)
      this._atlasSyncInterval = setInterval(runAtlasSync, every)
      if (typeof this._atlasSyncTimeout.unref === 'function') this._atlasSyncTimeout.unref()
    }

    // Step 0b3b: Shared space on disk (epic #195776) — keep ~/iris-space matching the projects the
    // server lists for this machine: pull each, delete each project folder that came off (it came off
    // because someone here can no longer see it). Runs the CLI's `iris hive space sync <this node>`
    // every IRIS_SPACE_SYNC_SECONDS (default 120); never overlaps itself; waits for a node id.
    // Off with IRIS_SPACE_SYNC=0.
    if (process.env.IRIS_SPACE_SYNC !== '0' && !this._spaceSyncInterval) {
      const every = Math.max(60, Number(process.env.IRIS_SPACE_SYNC_SECONDS) || 120) * 1000
      let lastError = null
      const runSpaceSync = () => {
        if (this._spaceSyncRunning || !this.nodeId) return
        this._spaceSyncRunning = true
        require('../lib/space-sync').runOnce({ nodeId: this.nodeId })
          .then((r) => {
            this._spaceSyncReport = r
            const err = r.error || r.skipped || null
            // Say a failure once, not every two minutes; say it again when it changes.
            if (err && err !== lastError) console.warn(`[space-sync] ${err}`)
            if (mentionsInvalidMachineKey(err) && this.machineKey) this.machineKey.claim('the space sync was refused').catch(() => {})
            lastError = err
            if (r.removed && r.removed.length) console.log(`[space-sync] took off project(s) ${r.removed.join(', ')}: no longer on this machine`)
            if (r.failed && r.failed.length) console.warn(`[space-sync] could not pull project(s) ${r.failed.join(', ')}`)
          })
          .catch((e) => console.warn(`[space-sync] run failed: ${e.message}`))
          .finally(() => { this._spaceSyncRunning = false })
      }
      this._spaceSyncTimeout = setTimeout(runSpaceSync, 90 * 1000)
      this._spaceSyncInterval = setInterval(runSpaceSync, every)
      if (typeof this._spaceSyncTimeout.unref === 'function') this._spaceSyncTimeout.unref()
    }

    // Step 0b4: Vault copies on drives (#193363) — when a drive is plugged in, catch up the vault
    // copies on it (`iris vault auto run`), and once a day rebuild lost copies on the vault's own
    // spares (`iris vault heal --auto`). The CLI does the work; this only notices mounts. Never
    // prompts (no TTY). Off with `iris vault auto off` or IRIS_VAULT_AUTO=0.
    if (process.env.IRIS_VAULT_AUTO !== '0' && !this._vaultAuto) {
      try {
        const { VaultAuto } = require('../lib/vault-auto')
        this._vaultAuto = new VaultAuto().start()
      } catch (e) {
        console.warn(`[vault-auto] not started: ${e.message}`)
      }
    }

    // Step 0c: Detect hardware profile (cached after first run)
    console.log('[daemon] Detecting hardware...')
    this.hardwareProfile = await detectProfile()
    console.log(`[daemon] Hardware: ${this.hardwareProfile.cpu.model} | ${this.hardwareProfile.memory.total_gb}GB RAM | GPU: ${this.hardwareProfile.gpu.available ? this.hardwareProfile.gpu.name : 'none'}`)
    // Radios and sensors (#187880). Async and backgrounded — the macOS probe takes ~4s and the
    // heartbeat only ever reads its cached result.
    startDeviceProbe()

    // Step 1: Authenticate with cloud and register as online
    console.log('[daemon] Authenticating with cloud...')
    // Tell the hub where this machine is reachable on the tailnet, so `hive fs` / `hive vault`
    // can resolve it from a FACT rather than by matching its Hive name against tailnet peer
    // names. Those names are chosen independently and the match fails outright for this very
    // machine ("AlexMaysnow1063" vs "alex-mayo-bisnow"), dead-ending the first call (#182368).
    // Best-effort: a machine off the tailnet advertises nothing and behaves exactly as before.
    const tailscaleIp = await detectTailscaleIp()
    this.tailscaleIp = tailscaleIp
    if (tailscaleIp) console.log(`[daemon] Tailnet address: ${tailscaleIp}`)

    const heartbeatPayload = {
      hardware_profile: this.hardwareProfile,
      ...(tailscaleIp ? { tailscale_ip: tailscaleIp } : {})
    }
    let heartbeatResult
    try {
      heartbeatResult = await this.cloud.sendHeartbeat(heartbeatPayload)
    } catch (err) {
      // Checked on start, like updates: a node key the hub rejects is repaired from the signed-in
      // account instead of 401-ing forever (#185896). daemon.js retries start() on failure, so a
      // user who signs in AFTER this fails is healed on the next retry with nothing else to run.
      if (!isRejectedKey(err)) throw err
      const heal = await healNodeKey({
        apiUrl: this.config.apiUrl,
        nodeName: this.nodeName,
        previousKey: this.cloud.apiKey,
        configPath: CONFIG_FILE,
        capabilities: { os: os.platform(), arch: os.arch(), cpus: os.cpus().length }
      })
      if (!heal.healed) throw err
      this.cloud.apiKey = heal.apiKey
      this.config.apiKey = heal.apiKey
      heartbeatResult = await this.cloud.sendHeartbeat(heartbeatPayload)
    }
    this.nodeId = heartbeatResult.node_id
    this._persistNodeId(this.nodeId)

    // Give the EXECUTOR its identity too. task-executor.js declares nodeId/nodeName and never
    // assigned them, so every result it stamped carried executed_by_node_id: null — the field
    // existed, the plumbing worked, and the value was always empty. A stamp that is reliably
    // null is worse than no stamp: it looks like an answer (#182312).
    if (this.executor) {
      this.executor.nodeId = this.nodeId
      this.executor.nodeName = this.nodeName
    }

    this._startVaultMaintenance()

    console.log(`[daemon] Node registered: ${this.nodeId}`)
    console.log(`[daemon] Name: ${this.nodeName}`)
    console.log(`[daemon] User: ${heartbeatResult.user_id ?? 'unknown'}`)
    console.log(`[daemon] API: ${this.config.apiUrl}`)
    console.log(`[daemon] Status: online | Active tasks: ${heartbeatResult.active_tasks}`)
    console.log(`[daemon] Max concurrent: ${this._maxConcurrent()}`)
    console.log(`[daemon] PID: ${process.pid}`)

    // Write status IMMEDIATELY after first heartbeat — don't wait for callback setup
    this._userId = heartbeatResult.user_id || null
    this._writeStatusFile()

    // Step 1b: Auto-bootstrap IRIS CLI if not installed
    await this._bootstrapCLI()

    // Step 1c: Check for bridge daemon updates (non-blocking)
    this._checkBridgeUpdate().catch(() => {})

    // Step 1d (#195014): re-sync the local Hive inbox from the server's message history. A
    // reinstall, a wiped ~/.iris or a new install on this node gets every message back. Non-blocking;
    // an unreachable server leaves the local inbox as it is. Off with IRIS_INBOX_SYNC=0.
    if (process.env.IRIS_INBOX_SYNC !== '0') {
      this._syncHiveInbox().catch(() => {})
    }

    // Step 2: Connect to Pusher
    const pusherKey = heartbeatResult.pusher_key || this.config.pusherKey
    const pusherCluster = heartbeatResult.pusher_cluster || this.config.pusherCluster
    const channel = heartbeatResult.channel || `private-node.${this.nodeId}`

    if (pusherKey) {
      console.log(`[daemon] Connecting to Pusher channel: ${channel}`)
      this.pusher = new PusherClient(pusherKey, pusherCluster, channel, this.cloud)
      await this.pusher.connect()
      this.pusher.onTaskDispatched((event) => this.handleTaskDispatched(event))
      // #184886 — a cancel reaches this machine now, not at the next heartbeat.
      this.pusher.onTaskCancelled((event) => this.handleTaskCancelled(event).catch(() => {}))
      // #192964 W1 — live follow. A follower asked the platform; the platform asked us. We stream that
      // one transcript to the platform, which broadcasts it to the session's Hive-members-only channel.
      this.sessionStreamer = new SessionStreamer({
        nodeId: this.nodeId,
        publish: (sessionId, envelopes) => this.cloud.post(`/api/v6/node-agent/sessions/${encodeURIComponent(sessionId)}/stream`, { envelopes })
      })
      this.pusher.onSessionFollow((event) => {
        const r = this.sessionStreamer.follow(event || {})
        if (!r.ok) console.log(`[live] not following ${event && event.session_id}: ${r.reason}`)
      })
      console.log('[daemon] Pusher connected — listening for tasks')
    } else {
      console.log('[daemon] No Pusher key — falling back to polling mode')
    }

    // Step 3: Start resource monitor (battery-aware Mycelium throttling)
    this.resourceMonitor = new ResourceMonitor({
      intervalMs: 30000,
      maxCpuThreshold: this.config.maxCpuThreshold || null
    })
    this.resourceMonitor.on('capacity-changed', ({ level, previous }) => {
      // Auto-hibernate on battery — auto-resume when plugged in
      if (level === 'hibernating' && !this.paused) {
        this.paused = true
        this.pauseReason = 'battery'
        console.log('[daemon] Battery detected — hibernating (no new tasks)')
      } else if (previous === 'hibernating' && level !== 'hibernating') {
        // Only auto-resume if we were paused by battery, not manually
        if (this.pauseReason === 'battery') {
          this.paused = false
          this.pauseReason = null
          console.log('[daemon] AC power restored — resuming task acceptance')
          // Pick up tasks dispatched while hibernating
          this.checkPendingTasks().catch(() => {})
        }
      }
      this._writeStatusFile()
    })
    this.resourceMonitor.start()

    // Provision Playwright Chromium on every node (#137525). Browser-driven
    // discovery (venue scrape, SOM, discover) silently returns 0 results when the
    // Chromium binary is missing. Install it once on startup — non-blocking so a
    // ~100MB download never holds up the daemon; idempotent (instant if present).
    if (chromiumInstalled()) {
      console.log('[daemon] Playwright Chromium present ✓')
    } else {
      console.log('[daemon] Playwright Chromium missing — installing in background (browser discovery needs it)')
      ensureChromiumInstalled({ background: true })
    }

    // Step 4: Start mesh networking FIRST so meshAuth/meshRegistry exist before the A2A server
    // registers the mesh routes. startA2AServer() calls _registerMeshRoutes(), which early-returns
    // when meshAuth is null — registering before mesh init left the whole mesh HTTP surface
    // unmounted (every /daemon/mesh/* 404'd, not 403'd) regardless of bind or auth (#182108).
    // _startMesh() depends only on env + objects built in the constructor, not on the HTTP server.
    this._startMesh()

    // Step 4b: Start A2A HTTP server (now mounts the mesh routes, since mesh objects exist)
    await this.startA2AServer()

    // Step 5: Start heartbeat loop (with capacity + status + session reporting)
    this.heartbeat = new Heartbeat(this.cloud, 30000)

    // A daemon that has not reached the hub in half an hour is not degraded, it is gone.
    // EXIT so launchd revives it: the one failure a supervisor cannot repair is a process
    // that stays alive doing nothing, and that is exactly what ran here for 26 hours —
    // last log line "Failed (7/5)", /daemon/health silent, deaf to SIGTERM, and showing
    // ONLINE in the fleet view throughout (#182371).
    //
    // Exit code 1 so the restart is visible as a failure in launchd's records rather than
    // looking like a clean stop. ThrottleInterval keeps this from becoming a tight loop
    // during a genuine hub outage, and the wedge clock resets on any success.
    // A blocked event loop cannot be detected from ON that loop. The first attempt here was
    // a setInterval measuring its own lateness; the machine disproved it in 94 seconds — a
    // timer on a blocked loop does not run, so it reports a block only AFTER recovery and is
    // silent forever for a block that never ends, which is the only case that matters.
    //
    // So the check lives in a worker thread with its own loop, reading a SharedArrayBuffer
    // this one stamps. Shared memory is the only channel that survives, because postMessage
    // would be delivered TO the stuck loop. On staleness the worker sends SIGKILL — measured:
    // the real incident ignored SIGTERM for an hour and required kill -9 (#182371).
    this.loopLiveness = new LoopLiveness({ thresholdMs: 60000, intervalMs: 1000 })
    this.loopLiveness.start()

    this.heartbeat.onWedged = (mins) => {
      console.error(`[daemon] Exiting after ${mins}m with no successful heartbeat — launchd will restart this node.`)
      process.exit(1)
    }
    // MeshLLM, if this node is configured to run it (HIVE_MESH_LLM in ~/.iris/bridge/.env).
    // Started BEFORE the model reporter so its first probe already sees the mesh. A bad setting
    // is logged and skipped — it must never take the node down with it.
    try {
      this.meshLlm = new MeshLlmSupervisor()
      if (!this.meshLlm.start()) this.meshLlm = null
    } catch (e) {
      console.error(`[mesh-llm] not started: ${e.message}`)
      this.meshLlm = null
    }
    this.localModels = new LocalModelReporter().start()
    // This machine's models, served to the owner's IRIS gateway through a relay tunnel (#191176).
    // Off unless ~/.iris/inference.json says so; re-read every 15 s so `iris hive models serve on`
    // needs no restart. The key is read live: a healed node rotates it.
    try {
      this.inference = new InferenceEndpoint({
        getKey: () => this.config.apiKey,
        getNodeId: () => this.nodeId,
        localModels: this.localModels,
        upstream: () => resolveLocalLlmConfig(process.env).baseUrl
      })
      // The tunnel to it, restarted when its process dies (#192752) — `serve on` starts it and walks away.
      this.tunnelKeepAlive = new TunnelKeepAlive({ getApiBase: () => this.config.apiUrl, getKey: () => this.config.apiKey })
      const inferenceTick = () => { this.inference.tick(); this.tunnelKeepAlive.tick() }
      inferenceTick()
      this._inferenceTimer = setInterval(inferenceTick, 15000)
      if (this._inferenceTimer.unref) this._inferenceTimer.unref()
    } catch (e) {
      console.error(`[inference] not started: ${e.message}`)
      this.inference = null
    }
    // IRIS Desktop on this machine, for the owner's iPhone app, through its own relay tunnel (#194511).
    // Off unless ~/.iris/phone.json says so; checks an hp1 token signed with the node key (read live),
    // refuses everything while "Allow access to this computer" is off, restarts its tunnel like #192752.
    // Who may still use this machine (#195843): fetched now and every 60 s with the node key; the phone
    // gate refuses a removed member's pass and closes what they still have open. A 401 here is a
    // rotated node key, picked up without a restart.
    this.access = new NodeAccess({
      getNodeId: () => this.nodeId,
      request: (p) => this.cloud.get(p),
      onKeyRejected: () => this._pickUpNodeKey('access list')
    })
    // The machine's own limited key (#195866): collect a re-minted one with the node key — now (a
    // rotation may have happened while the daemon was down), after a node-key rotation is picked up,
    // and whenever a script or the space sync reports invalid_machine_key. Only on an IRIS machine.
    this.machineKey = new MachineKeyClaimer({
      getNodeId: () => this.nodeId,
      request: (p) => this.cloud.post(p, {})
    })
    this.cloud.onInvalidMachineKey = () => { this.machineKey.claim('the machine key was refused').catch(() => {}) }
    try { this.machineKey.restore() } catch { /* never blocks start */ }
    this.machineKey.claim('start').catch(() => {})
    const accessTick = () => this.access.sync().then(() => { if (this.phone) this.phone.dropRemoved() }).catch(() => {})
    accessTick()
    this._accessTimer = setInterval(accessTick, ACCESS_SYNC_MS)
    if (this._accessTimer.unref) this._accessTimer.unref()
    try {
      this.phone = new PhoneEndpoint({ getKey: () => this.config.apiKey, getNodeId: () => this.nodeId, access: this.access, keyRevoked: () => !!this._nodeKeyRejected })
      this.phoneTunnel = new TunnelKeepAlive({
        getApiBase: () => this.config.apiUrl,
        getKey: () => this.config.apiKey,
        readSettings: readPhoneSettings,
        enableHint: 'turn phone access on again (it records the tunnel in ~/.iris/phone.json)',
        log: (m) => console.log(`[phone] ${m}`)
      })
      // #198027: on by default once this machine is signed in as its owner, unless phone.json exists
      // (the owner's switch, on or off), remote access is off, or this is a cloud machine (its
      // supervisor does it). Runs `iris hive phone on` once; see phone-default.js.
      this.phoneDefault = new PhoneDefault({ getOwnerUserId: () => this._userId, getNodeName: () => this.nodeName })
      const phoneTick = () => {
        this.phone.tick(); this.phoneTunnel.tick()
        try { this.phoneDefault.tick() } catch (e) { console.error(`[phone] default-on check failed: ${e.message}`) }
      }
      phoneTick()
      this._phoneTimer = setInterval(phoneTick, 15000)
      if (this._phoneTimer.unref) this._phoneTimer.unref()
    } catch (e) {
      console.error(`[phone] not started: ${e.message}`)
      this.phone = null
    }
    // #196662 B9: close `iris hive browser session`s nobody has used for their idle time (default
    // 15 min). agent-browser's own --idle-timeout is the backstop while this daemon is down.
    try {
      const browserSessions = require('./browser-sessions')
      const sweepBrowserSessions = () => {
        try {
          const closed = browserSessions.sweep({
            close: (e) => {
              const { spawn } = require('child_process')
              const version = process.env.AGENT_BROWSER_VERSION || 'latest'
              const child = spawn(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['-y', `agent-browser@${version}`, '--session', e.name, 'close'],
                { stdio: 'ignore', detached: true, shell: process.platform === 'win32' })
              child.on('error', () => {})
              child.unref()
            }
          })
          if (closed.length) console.log(`[browser-sessions] closed idle session(s): ${closed.join(', ')}`)
        } catch (e) {
          console.error(`[browser-sessions] sweep failed: ${e.message}`)
        }
      }
      this._browserSessionTimer = setInterval(sweepBrowserSessions, 60000)
      if (this._browserSessionTimer.unref) this._browserSessionTimer.unref()
    } catch (e) {
      console.error(`[browser-sessions] not started: ${e.message}`)
    }
    this.heartbeat.getStateCallback = () => ({
      capacity: this.resourceMonitor ? this.resourceMonitor.getCapacity() : null,
      // Re-sent on EVERY heartbeat, not just at registration. Sending it once at startup
      // meant a hub that was mid-deploy when this node registered simply dropped it, and
      // nothing re-offered it until the next daemon restart — the node would sit there
      // advertising nothing while believing it had reported (#182368). Measured exactly
      // that way: the daemon logged "Tailnet address: 100.x.y.z" and the hub had no
      // record of it. It is a cached string; re-sending costs nothing.
      ...(this.tailscaleIp ? { tailscale_ip: this.tailscaleIp } : {}),
      paused: this.paused,
      pause_reason: this.pauseReason,
      // HOW LONG THIS PROCESS HAS BEEN ALIVE (#182434).
      //
      // The cloud marks a node offline only when it MISSES heartbeats. A node that
      // crash-loops heartbeats once per restart, so it never misses one, and the fleet view
      // shows the same steady ONLINE as a machine that has been up for eight hours. Work
      // keeps being dispatched to it; a task lands mid-crash and hangs to timeout, which
      // reads to the caller as a broken transport rather than a machine that went away.
      //
      // Uptime is what separates those two states: across successive beats a stable node's
      // climbs, a crash-looping node's keeps resetting toward zero. Additive and derived
      // from the process itself — no persistence, so nothing new can go stale or lie.
      // WHAT THIS MACHINE CAN ACTUALLY DO (S1.2/S2.2), so the hub can refuse to dispatch a
      // script whose requirements this node cannot satisfy — instead of running it here and
      // returning a confident empty result, which is the failure the epic is about.
      //
      // Sent from a CACHE, never probed inline: this launches a browser and makes an outbound
      // request, and a heartbeat that can block is a heartbeat that makes a healthy node look
      // dead. OMITTED entirely until the first probe lands — an empty map would assert the node
      // has no permissions and the gate would refuse work for a reason that is not true.
      ...(this._permissions ? { permissions: this._permissions } : {}),
      uptime_seconds: Math.round(process.uptime()),
      started_at: new Date(Date.now() - process.uptime() * 1000).toISOString(),
      // OMITTED when the refresh could not run. Presence of this key is the signal the
      // server uses: absent means "no update, preserve what you have", an explicit []
      // means "I looked, there are none". Sending [] on failure is what let a machine
      // that had stopped reporting keep showing 20 fossils as live (#183538).
      //
      // And the list says whether it is COMPLETE: which providers hit the per-provider cap and
      // which could not be asked (epic #185632). Both were computed and only logged, so a
      // capped 50 was indistinguishable from a real 50.
      ...sessionReportFields({
        reportable: this._sessionsReportable === true,
        sessions: this._sessionsReportable === true ? this._getLocalSessions() : [],
        truncated: this._cachedSessionsTruncated,
        unreachable: this._cachedSessionsUnreachable,
        reason: this._sessionsUnreportedReason || (this._sessionsReportable === true ? null : 'the first session refresh has not finished yet'),
      }),
      session_capabilities: this._getSessionCapabilities(),
      // Which LOCAL DATA SOURCES this machine can actually serve right now, with a
      // reason for every one it cannot. Reported on every heartbeat (30s) rather than
      // baked into the install-time hardware_profile, because the answer changes:
      // a vault gets created, Full Disk Access gets granted, Mail gets uninstalled.
      // The old profile was cached forever, which is how `apple_mail: false` — a
      // detection bug fixed in schema v2 — stayed wrong on every Mac for months.
      // WHICH BUILD is this node running.
      //
      // Nothing reported it, so there was no way to see that 10 of 11 nodes were running
      // daemons that predate `bridge_call` — they were correctly excluded from routing and
      // completely invisible in the fleet view, so local data sources silently worked on
      // exactly one machine (#178758). A fleet you cannot inventory cannot be rolled out to.
      //
      // package.json is 2.0.0 forever, so the COMMIT is the version (#191614): daemon_commit /
      // daemon_drift come from the install manifest (lib/version-manifest.js), "unknown" without
      // one. The hub stores only whitelisted keys and daemon_version is one of them, so the
      // commit also rides inside it as build metadata ("2.0.0+<sha>[.drift]") — visible in the
      // fleet with no server change.
      ...versionFields(),
      // Background auto-update (#195099): on or off, last check, last result (from → to). The hub
      // keeps only whitelisted keys; until this one is, it is visible locally (iris hive doctor).
      ...(this.autoUpdate ? { daemon_auto_update: this.autoUpdate.report() } : {}),
      // #196662 B9/B10: open `iris hive browser session`s (ids and times, at most 10 — never a
      // token or a page) and the SITE NAMES this machine holds a saved sign-in for (file names in
      // ~/.iris/sessions — never a cookie). `session list` reads the first from any machine;
      // `--node auto --as <site>` uses the second to pick the machine that has the sign-in.
      ...(() => {
        try {
          return {
            browser_sessions: require('./browser-sessions').report(),
            browser_signins: require('./browser-agent-extras').savedSiteNames()
          }
        } catch (e) {
          return {}
        }
      })(),
      // Separate from the package version on purpose: this is the CONTRACT version for what
      // the daemon can serve. Bump it when capabilities change, so the cloud can answer "is
      // this node new enough for X" without string-comparing release numbers.
      // 3 — device_capabilities (radios + sensors, #187880).
      capability_schema: 3,
      // Physical radio/sensor COUNTS — wifi, bluetooth, camera, audio_in, audio_out. The cloud
      // derives the routing flags from these. null until the first background probe finishes,
      // and on platforms we cannot probe: null is UNKNOWN, and the cloud leaves flags alone.
      device_capabilities: getDeviceReport(),
      // Structured task types this node can RUN, not merely parse. The cloud mirrors these
      // into capabilities and routes the type only to nodes that report it true.
      task_capabilities: (() => {
        try {
          return {
            // #194307: a shared room's Stop. Advertised so the cloud only sends session_abort to
            // a daemon that implements it — an older one would run its prompt as a shell command.
            session_abort: true,
            // #195950: can run rented IRIS machines as local containers (docker answers here).
            machine_host: require('./machine-host-task').capability(),
            // #195965: can give a machine an encrypted /data (helper installed, sudo allows it).
            machine_host_encrypted: require('./machine-host-task').encryptedCapability(),
            browser_use: require('./browser-use-task').browserUseCapability(),
            // #187922: the type plus which desktops this node can bring up (own / Lume VM / container).
            ...require('./computer-use-task').computerUseCapabilities()
          }
        } catch (e) {
          console.error(`[heartbeat] task capability probe failed: ${e.message}`)
          return null
        }
      })(),
      // Encrypted vaults: is this machine's disk encrypted at rest? The cloud mirrors `encrypted`
      // into the `disk_encrypted` capability and routes PHI tasks ONLY to nodes reporting true.
      // null = could not tell, which routes like false. Cached for an hour (FDE rarely changes).
      disk_encryption: (() => {
        try { return require('../lib/disk-encryption').diskEncryptionReport() } catch { return null }
      })(),
      // Does this node come back after a restart with nobody logged in (#196061)? A macOS
      // LaunchAgent waits for a login; Linux needs linger for a user unit. And is this Mac backed
      // up (#195977)? Both from an hourly cache, never probed here; omitted until the first lands.
      ...((() => { try { const b = require('../lib/boot-start').heartbeatField(); return b === undefined ? {} : { boot_start: b } } catch { return {} } })()),
      ...((() => { try { const b = require('../lib/backup-report').heartbeatField(); return b === undefined ? {} : { backup: b } } catch { return {} } })()),
      // Encrypted vaults on this node: names, bloq, locked, size. Never contents or file names.
      encrypted_vaults: require('../lib/encrypted-vault').heartbeatReport(),
      bridge_capabilities: (() => {
        try {
          return require('./bridge-registry').capabilities()
        } catch (e) {
          // Never let a capability probe take the heartbeat down; a node that stops
          // heartbeating looks OFFLINE, which is a far worse lie than an absent field.
          console.error(`[heartbeat] bridge capability probe failed: ${e.message}`)
          return null
        }
      })(),
      // Hardware the cloud may ROUTE on, as opposed to hardware it merely displays. The GPU in
      // `hardware_profile` is detected once at startup and cached for 24h, which is fine for a
      // spec sheet and wrong for a routing decision; this is probed on the heartbeat and proven
      // by the driver answering (#182020). Mirrored into `capabilities` server-side, so
      // `--requires gpu` finally matches something.
      // The models this node's local model server can answer for — Ollama's own, or every model
      // on the mesh when it points at MeshLLM — so the hub sends a `local_llm` task only where
      // its model can run. From a background cache; omitted until the first probe lands.
      ...(this.localModels && this.localModels.report() ? { local_llm: this.localModels.report() } : {}),
      // Whether this machine serves its models to the owner's gateway, and where (#191176). Sent
      // when off too ({enabled:false}): the hub keeps a stale report for an absent key.
      ...(this.inference && this.inference.report() ? { inference: this.inference.report() } : {}),
      // Whether the owner's phone can reach IRIS Desktop here, and where (#194511). Explicit when off.
      ...(this.phone ? { phone: this.phone.report() } : {}),
      // What the phone gate enforces (#195843): whether the platform's access list has arrived.
      ...(this.access ? { access: this.access.report() } : {}),
      // The last worktree sweep (#188702): how many, whether over the cap, why the rest were kept.
      ...(this._worktreeReport ? { worktrees: this._worktreeReport } : {}),
      // What each live session's worktree has touched (#193188): the server compares sessions
      // linked to board items and tells both sides of an overlap through the Hive inbox.
      // Omitted until the first scan lands; the server then keeps what it had.
      ...(Array.isArray(this._workFilesReport) ? { work_files: this._workFilesReport } : {}),
      ...(this._atlasSyncReport ? { atlas_sync: this._atlasSyncReport } : {}),
      // The last shared-space sync (epic #195776): projects on disk, any taken off, any that failed.
      ...(this._spaceSyncReport ? { space_sync: this._spaceSyncReport } : {}),
      // Live free space on ~/.iris, plus the last failed state write (#188700). Omitted when the
      // platform cannot measure it; the cloud keeps the startup number then.
      ...((() => { try { const d = require('../lib/disk-report').diskReport(); return d ? { disk: d } : {} } catch { return {} } })()),
      hardware_capabilities: (() => {
        try {
          return { gpu: require('./hardware-profile').gpuCapability() }
        } catch (e) {
          // Same rule as the probes above: never take the heartbeat down over a capability.
          // null clears the flag server-side, which is the safe direction — a node that cannot
          // prove a GPU stops receiving GPU work.
          console.error(`[heartbeat] gpu capability probe failed: ${e.message}`)
          return null
        }
      })(),
      // Power/load truth so the cloud can SEE which nodes are on battery / hibernating and
      // route heavy (browser) work to AC-powered nodes. The daemon already computes this for
      // its own battery-aware throttling; we just surface it. Additive — no behavior change.
      power: (this.resourceMonitor && this.resourceMonitor.capacity) ? {
        on_battery: this.resourceMonitor.capacity.on_battery,
        battery_pct: this.resourceMonitor.capacity.battery_pct,
        level: this.resourceMonitor.capacity.level,
        cpu_pct: this.resourceMonitor.capacity.cpu_pct
      } : null,
      local_schedules: this.scheduleRegistry
        ? (() => {
            const list = this.scheduleRegistry.list()
            const running = list.filter(s => s.running === true).length
            if (list.length > 0) {
              console.log(`[heartbeat] Reporting ${list.length} schedules (${running} running) to cloud`)
            }
            return list
          })().map(s => ({
            id: s.id,
            filename: s.filename,
            cron: s.cron,
            enabled: s.enabled !== false,
            running: s.running === true,
            started_at: s.started_at || null,
            last_run: s.last_run || null,
            last_status: s.last_status || null,
            last_duration_ms: s.last_duration_ms || null,
            run_count: s.run_count || 0
          }))
        : [],
      heartbeat_state: this.heartbeat.state,
      local_ip: this._getLocalIp(),
      max_concurrent: this._maxConcurrent(),
      // running ∪ reserved ∪ queued (gate.visibleIds) ∪ pending-accept — so the server
      // sees gate-queued tasks and never orphans or double-dispatches them.
      running_task_ids: [...new Set([
        ...(this.executor ? this.executor.gate.visibleIds() : []),
        ...this.pendingTaskIds
      ])]
    })
    this.sessionIndexBackfill = new (require('./session-index-backfill').SessionIndexBackfill)({
      post: (path, body) => this.cloud.post(path, body)
    })
    this.heartbeat.onPingCallback = () => {
      this._writeStatusFile()
      this._refreshSessionCache() // refresh session data after each heartbeat
      // Full session list to the recall index — at most daily; the heartbeat carries only 25/provider (#191232).
      this.sessionIndexBackfill.maybeRun().catch(() => {})
      if (this.scheduleRegistry) this.scheduleRegistry.flushPending().catch(() => {})
    }
    // #187457 — a push subscription can die silently, and the heartbeat reply's dispatched_count does
    // not reveal it (it counts only what the heartbeat itself dispatched). So after each successful
    // heartbeat, when there is room, ask for our own assigned/dispatched tasks. Dedup drops doubles.
    this._lastPendingPollAt = 0
    this.heartbeat.onAuthRejected = () => this._pickUpNodeKey('heartbeat')
    this.heartbeat.onHeartbeatOk = (result) => {
      // #188699: tasks the platform already ended (timed out, cancelled) that this node is still
      // running. Before this nothing ever told the node, so they ran to the end anyway.
      const stop = Array.isArray(result?.cancel_task_ids) ? result.cancel_task_ids : []
      for (const id of stop) {
        if (this.executor && this.executor.killTask(String(id), 'ended by the platform (timed out or cancelled)')) {
          console.log(`[heartbeat] stopped task ${String(id).slice(0, 8)} — the platform already ended it`)
        }
      }
      const active = this.executor ? this.executor.runningTasks.size : 0
      if (!shouldPollPending({ now: Date.now(), lastPollAt: this._lastPendingPollAt, active, max: this._maxConcurrent(), paused: this.paused })) return
      this._lastPendingPollAt = Date.now()
      this.checkPendingTasks().catch(() => {})
    }
    // "Allow access to this computer" OFF (epic #192964): every beat says goodbye, so the hub lists
    // this machine as offline, and a flip is reported within ~2 s instead of at the next beat.
    const reportState = this.heartbeat.getStateCallback
    this.heartbeat.getStateCallback = () => remoteAccess.withRemoteAccess(reportState())
    this._unwatchRemoteAccess = remoteAccess.watch((allowed) => {
      console.log(`[daemon] remote access ${allowed ? 'ON' : 'OFF'} — telling the hub now`)
      this.heartbeat.ping().catch(() => {})
    })
    this.heartbeat.start()
    if (!remoteAccess.remoteAccessAllowed()) this.heartbeat.ping().catch(() => {})

    // Step 5b: Start local schedule registry
    this._startScheduleRegistry()

    // Initial session cache population
    this._cachedSessions = []
    this._cachedSessionsTruncated = []
    this._cachedSessionsUnreachable = []
    // Starts false: until the first refresh succeeds this node has not confirmed anything,
    // and must not overwrite a good list with a hopeful empty one.
    this._sessionsReportable = false
    this._refreshSessionCache()

    // Step 6: Listen for SIGUSR1 (pause/resume toggle from CLI)
    process.on('SIGUSR1', () => this._handleConfigReload())

    // Step 6b (#191560): tasks the PREVIOUS daemon process started and never reported on died with
    // it. Say so now, so their callers stop waiting, before taking new work.
    if (this.inflight && this.inflight.list().length) {
      const left = this.inflight.list()
      const done = await reportInterrupted(this.cloud, left, `the IRIS daemon on ${this.nodeName} stopped while this task ran (it has since restarted); it did not finish`, 5000)
      for (const id of done) this.inflight.remove(id)
      console.log(`[daemon] Reported ${done.length}/${left.length} task(s) interrupted by the last restart: ${left.map((i) => i.slice(0, 8)).join(', ')}`)
    }

    // Step 7: Check for any pending tasks already assigned
    if (!this.paused) {
      await this.checkPendingTasks()
    }

    this.running = true
    this._writeStatusFile()
    this._startAutoUpdate()
    // #195965: encrypted IRIS machines come back locked after a restart (the key only lived in RAM).
    // Reopen them with keys from the platform; a released lease gets no key and stays locked.
    if (require('./machine-host-task').encryptedCapability()) {
      require('./machine-host-task').reconcileEncryptedMachines({ cloud: this.cloud })
        .catch((e) => console.error(`[machine-host] reconcile failed: ${e.message}`))
    }
    console.log(`[daemon] Ready — waiting for tasks...${this.paused ? ' (PAUSED)' : ''}`)
  }

  /**
   * Background auto-update (#195099): a few minutes after start, then every ~6 h with jitter, move
   * to the CI-gated stable pin through `iris daemon update` — never while work is running. See
   * lib/auto-update.js. A failure here must never stop the daemon.
   */
  _startAutoUpdate () {
    try {
      const au = require('../lib/auto-update')
      this.autoUpdate = new au.AutoUpdater({
        runningCommit: () => {
          try {
            const c = require('../lib/version-manifest').running().report().daemon_commit
            return /^[0-9a-f]{40}$/.test(c) ? c : null
          } catch { return null }
        },
        busy: () => au.busyReason({
          runningTasks: this._slotsInUse(),
          pendingTasks: this.pendingTaskIds ? this.pendingTaskIds.size : 0,
          queuedTasks: this.executor && this.executor.gate && typeof this.executor.gate.queuedCount === 'function' ? this.executor.gate.queuedCount() : 0,
          sessions: this._cachedSessions || []
        })
      })
      this.autoUpdate.start()
    } catch (e) {
      console.error(`[auto-update] not started: ${e.message}`)
    }
  }

  /** Page the server's history for this machine into ~/.iris/hive/inbox (#195014). */
  async _syncHiveInbox () {
    const store = require('../lib/hive-inbox-store')
    const dir = store.assertOutsideInstall(store.inboxDir(), store.installRoots())
    const r = await store.syncFromServer(this.cloud, dir)
    if (r.error) {
      console.warn(`[hive-inbox] History re-sync skipped: ${r.error}`)
    } else if (r.added || r.updated || r.pushedArchives) {
      console.log(`[hive-inbox] Re-synced from history: ${r.added} restored, ${r.updated} updated, ${r.pushedArchives} local clear(s) sent to the server`)
    }
    try { store.prune(dir) } catch { /* housekeeping only */ }
    this._inboxSync = { ...r, at: new Date().toISOString() }
    return r
  }

  // ─── Pause/Resume Kill Switch ─────────────────────────────────

  _loadPauseState () {
    try {
      if (fs.existsSync(CONFIG_FILE)) {
        const config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'))
        if (config.paused === true) {
          this.paused = true
          this.pauseReason = 'manual'
        }
      }
    } catch { /* no config file yet */ }
  }

  /**
   * Write this daemon's own node id to ~/.iris/config.json.
   *
   * It was only ever held in memory, so `config.json` on this machine had no `node_id` at all
   * while MacBookPro's did — and a daemon that cannot say which node it is cannot refuse work
   * addressed to a different one. Measured 2026-08-24: a task dispatched to MacBookPro
   * executed here instead (#182312). Persisting it also means anything else that reads the
   * config (the CLI, a support dump, the next restart) agrees with the hub about who this is.
   */
  _persistNodeId (nodeId) {
    if (!nodeId) return
    try {
      let config = {}
      if (fs.existsSync(CONFIG_FILE)) {
        config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'))
      }
      if (config.node_id === nodeId) return
      const previous = config.node_id
      config.node_id = nodeId
      const dir = path.dirname(CONFIG_FILE)
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
      writeFileAtomic(CONFIG_FILE, JSON.stringify(config, null, 2))
      console.log(previous
        ? `[daemon] node_id changed in config: ${previous} -> ${nodeId}`
        : `[daemon] node_id persisted to config: ${nodeId}`)
    } catch (err) {
      console.error('[daemon] Failed to persist node_id:', err.message)
    }
  }

  _savePauseState () {
    try {
      let config = {}
      if (fs.existsSync(CONFIG_FILE)) {
        config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'))
      }
      config.paused = this.paused
      const dir = path.dirname(CONFIG_FILE)
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
      writeFileAtomic(CONFIG_FILE, JSON.stringify(config, null, 2))
    } catch (err) {
      console.error('[daemon] Failed to save pause state:', err.message)
    }
  }

  _handleConfigReload () {
    console.log('[daemon] SIGUSR1 received — reloading config...')
    try {
      if (fs.existsSync(CONFIG_FILE)) {
        const config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'))
        const wasPaused = this.paused
        this.paused = config.paused === true
        this.pauseReason = this.paused ? 'manual' : null

        if (wasPaused !== this.paused) {
          console.log(`[daemon] ${this.paused ? 'PAUSED' : 'RESUMED'} via config reload`)
          this._writeStatusFile()
        }
      }
    } catch (err) {
      console.error('[daemon] Config reload failed:', err.message)
    }
  }

  pause (reason = 'manual') {
    this.paused = true
    this.pauseReason = reason
    this._savePauseState()
    this._writeStatusFile()
    console.log(`[daemon] Paused (${reason})`)
  }

  resume () {
    this.paused = false
    this.pauseReason = null
    this._savePauseState()
    this._writeStatusFile()
    console.log('[daemon] Resumed')
    // Check for tasks that were dispatched while paused/hibernating
    this.checkPendingTasks().catch(err => {
      console.log(`[daemon] Post-resume task check failed: ${err.message}`)
    })
  }

  // ─── Status File for Electron Menu Bar ────────────────────────

  _writeStatusFile () {
    try {
      const status = {
        status: this.paused ? (this.pauseReason === 'battery' ? 'hibernating' : 'paused') : 'active',
        reason: this.pauseReason,
        pid: process.pid,
        node_id: this.nodeId,
        node_name: this.nodeName,
        capacity: this.resourceMonitor ? this.resourceMonitor.getCapacity() : null,
        heartbeat: this.heartbeat ? { state: this.heartbeat.state, fail_count: this.heartbeat.failCount } : null,
        running_tasks: this.executor ? this.executor.runningTasks.size : 0,
        // #195843: set when the platform rotated this machine's key and the daemon could not re-register.
        ...(this._nodeKeyRejected ? { node_key: { status: 'rotated', ...this._nodeKeyRejected } } : {}),
        uptime_s: Math.floor(process.uptime()),
        last_updated: new Date().toISOString()
      }

      const dir = path.dirname(STATUS_FILE)
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(STATUS_FILE, JSON.stringify(status, null, 2))
    } catch { /* non-critical */ }
  }

  /**
   * The node key was rejected while running (#195843): the platform rotated it. Adopt the new one —
   * from ~/.iris/config.json if something already wrote it, else by re-registering with the signed-in
   * account — everywhere it is read (cloud client, phone/inference endpoints, tunnels read it live).
   * At most once a minute, never two at once. Never throws.
   */
  _pickUpNodeKey (why) {
    if (this._keyPickup) return this._keyPickup
    if (this._keyPickupAt && Date.now() - this._keyPickupAt < 60 * 1000) return Promise.resolve(null)
    this._keyPickupAt = Date.now()
    const previousKey = this.cloud.apiKey
    this._keyPickup = pickUpNodeKey({
      currentKey: previousKey,
      configPath: CONFIG_FILE,
      heal: () => healNodeKey({
        apiUrl: this.config.apiUrl,
        nodeName: this.nodeName,
        previousKey,
        configPath: CONFIG_FILE,
        capabilities: { os: os.platform(), arch: os.arch(), cpus: os.cpus().length }
      })
    }).then((r) => {
      if (!r) {
        // Don't keep serving the old key: phone passes signed with it are refused until the owner
        // re-connects (sign in on this machine, or `iris hive connect`); retried on every 401.
        if (!this._nodeKeyRejected) console.error(`[daemon] MACHINE KEY CHANGED (${why}): the platform rotated this machine's key and it could not re-register (no owner sign-in here). Phone access is off until the owner re-connects: sign in to IRIS on this machine, or run: iris hive connect`)
        this._nodeKeyRejected = { at: new Date().toISOString(), message: 'machine key changed — owner must re-connect' }
        this._writeStatusFile()
        return null
      }
      this._nodeKeyRejected = null
      this.cloud.apiKey = r.apiKey
      this.config.apiKey = r.apiKey
      console.log(`[daemon] node key rejected (${why}) — picked up the new one (${r.source === 'config' ? 'from ~/.iris/config.json' : 're-registered with the signed-in account'}), no restart needed`)
      if (this.heartbeat) this.heartbeat.ping().catch(() => {})
      if (this.access) this.access.sync().then(() => { if (this.phone) this.phone.dropRemoved() }).catch(() => {})
      // A rotation re-mints the machine's own key too (#195866): collect it with the new node key.
      if (this.machineKey) { this.machineKey.lastAt = null; this.machineKey.claim('node key rotated').catch(() => {}) }
      return r
    }).catch(() => null).finally(() => { this._keyPickup = null })
    return this._keyPickup
  }

  // ─── A2A HTTP Server ─────────────────────────────────────────────
  async startA2AServer () {
    // Embedded mode: mount daemon routes on the bridge's express app (no new server)
    const useEmbedded = !!this.externalApp
    let app

    if (useEmbedded) {
      app = this.externalApp
      console.log('[daemon] Mounting daemon endpoints on bridge server (embedded mode)')
    } else {
      const express = require('express')
      app = express()
      // On a shared IRIS machine (IRIS_DAEMON_LOCAL_UIDS set by the image), only the daemon's own OS
      // user may use this API: the agent's commands run as `iris-agent` and must not be able to run a
      // script as the owner here (#195839). A no-op everywhere else.
      app.use(require('./local-peer').guard())
      app.use(express.json({ limit: '50mb' }))
    }

    const a2aPort = parseInt(process.env.A2A_PORT || '3200', 10)
    const prefix = useEmbedded ? '/daemon' : ''

    // Full Disk Access, with the exact file to approve and whether a restart is all that's left.
    // `iris pulse`, `iris mail`, `iris doctor` and `iris-daemon grant-access` all read this, so a
    // blind spot always comes with its fix (see daemon/fda-status.js).
    app.get(`${prefix}/permissions`, async (req, res) => {
      try {
        res.json(await require('./fda-status').permissionsReport())
      } catch (e) {
        res.status(500).json({ error: `permissions check failed: ${e.message}` })
      }
    })

    // Health check — in embedded mode, augment the bridge's /health instead
    app.get(`${prefix}/health`, (req, res) => {
      let persistentProcesses = 0
      try {
        const pm2List = execSync('pm2 jlist 2>/dev/null', { encoding: 'utf-8' })
        persistentProcesses = JSON.parse(pm2List).length
      } catch { /* pm2 not available or no processes */ }

      res.json({
        status: this.paused ? (this.pauseReason === 'battery' ? 'hibernating' : 'paused') : 'online',
        paused: this.paused,
        pause_reason: this.pauseReason,
        node_id: this.nodeId,
        node_name: this.nodeName,
        running_tasks: this.executor.runningTasks.size,
        ...(this._nodeKeyRejected ? { node_key: { status: 'rotated', ...this._nodeKeyRejected } } : {}),
        persistent_processes: persistentProcesses,
        ingest_buffer: this.ingestBuffer.length,
        uptime_s: Math.floor(process.uptime()),
        // Standalone (no bridge on this port, as on a Windows node run by a scheduled task) this
        // IS the /health `iris daemon update` reads to prove the new code runs. Without the commit
        // every update there rolled back after 180s, the new daemon healthy (#192109).
        ...versionFields()
      })
    })

    // Queue — show all active/running tasks with details
    app.get(`${prefix}/queue`, (req, res) => {
      const tasks = []
      if (this.executor && this.executor.runningTasks) {
        for (const [taskId, entry] of this.executor.runningTasks) {
          tasks.push({
            id: taskId,
            title: entry._taskTitle || null,
            type: entry._taskType || null,
            pid: entry.pid || null,
            tmux_session: entry.tmux ? entry.sessionName : null,
            started: entry._startedAt ? new Date(entry._startedAt).toISOString() : null,
            uptime_s: entry._startedAt ? Math.round((Date.now() - entry._startedAt) / 1000) : null,
          })
        }
      }
      const capacity = this.resourceMonitor ? this.resourceMonitor.getCapacity() : {}
      res.json({
        active_tasks: tasks.length,
        paused: this.paused,
        capacity: capacity.level || 'unknown',
        tasks,
        pending_local: [...this.pendingTaskIds],
        // Admission gate: running/reserved holders, the visible queue, and live resource locks.
        gate: this.executor && this.executor.gate ? this.executor.gate.snapshot() : null,
      })
    })

    // ─── tmux session endpoints ─────────────────────────────────────────
    // These power the MCP tools (hive_swarm, hive_panes, hive_sessions)
    // and the TUI sidebar. External agents never touch tmux directly.

    app.get(`${prefix}/tmux/sessions`, (req, res) => {
      if (!this.executor.tmux.available) {
        return res.json({ sessions: [], tmux_available: false })
      }
      res.json({ sessions: this.executor.tmux.listActive(), tmux_available: true })
    })

    app.get(`${prefix}/tmux/sessions/:name/panes`, (req, res) => {
      if (!this.executor.tmux.available) {
        return res.status(503).json({ error: 'tmux not available' })
      }
      const session = this.executor.tmux.getSession(req.params.name)
      if (!session) {
        return res.status(404).json({ error: `Session ${req.params.name} not found` })
      }
      const lines = parseInt(req.query.lines || '20', 10)
      const panesWithOutput = session.panes.map(p => ({
        ...p,
        output: this.executor.tmux.captureOutput(req.params.name, p.index, lines) || ''
      }))
      res.json({ session: req.params.name, panes: panesWithOutput })
    })

    app.post(`${prefix}/tmux/sessions/:name/input`, (req, res) => {
      if (!this.executor.tmux.available) {
        return res.status(503).json({ error: 'tmux not available' })
      }
      const { pane, text } = req.body || {}
      if (text === undefined || text === null) {
        return res.status(400).json({ error: 'text is required' })
      }
      try {
        this.executor.tmux.sendInput(req.params.name, pane || 0, String(text))
        res.json({ ok: true })
      } catch (err) {
        res.status(500).json({ error: err.message })
      }
    })

    // Swarm event log — returns structured JSONL events for a session
    app.get(`${prefix}/tmux/sessions/:name/events`, (req, res) => {
      const eventsFile = path.join(os.homedir(), '.iris', 'tmux-logs', `${req.params.name}-events.jsonl`)
      try {
        if (!fs.existsSync(eventsFile)) {
          return res.json({ events: [], session: req.params.name })
        }
        const lines = fs.readFileSync(eventsFile, 'utf-8').split('\n').filter(Boolean)
        const limit = parseInt(req.query.limit || '50', 10)
        const events = lines.slice(-limit).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
        res.json({ events, session: req.params.name, total: lines.length })
      } catch (err) {
        res.status(500).json({ error: err.message })
      }
    })

    app.delete(`${prefix}/tmux/sessions/:name`, (req, res) => {
      if (!this.executor.tmux.available) {
        return res.status(503).json({ error: 'tmux not available' })
      }
      try {
        this.executor.tmux.cleanup(req.params.name)
        res.json({ ok: true, killed: req.params.name })
      } catch (err) {
        res.status(500).json({ error: err.message })
      }
    })

    app.get(`${prefix}/tmux/ledger`, (req, res) => {
      if (!this.executor.tmux.available) {
        return res.status(503).json({ error: 'tmux not available' })
      }
      const limit = parseInt(req.query.limit || '50', 10)
      const filters = {}
      if (req.query.source) filters.source = req.query.source
      if (req.query.type) filters.type = req.query.type
      if (req.query.status) filters.status = req.query.status
      res.json({ entries: this.executor.tmux.readLedger(limit, filters) })
    })

    // Capacity — resource monitor snapshot (CPU, RAM, battery, level)
    app.get(`${prefix}/capacity`, (req, res) => {
      res.json(this.resourceMonitor ? this.resourceMonitor.getCapacity() : { level: 'unknown' })
    })

    // SOM status — read ~/.iris/som-status.json
    app.get(`${prefix}/som-status`, (req, res) => {
      const statusPath = path.join(os.homedir(), '.iris', 'som-status.json')
      try {
        if (fs.existsSync(statusPath)) {
          res.json(JSON.parse(fs.readFileSync(statusPath, 'utf-8')))
        } else {
          res.json({ error: 'No SOM status yet — run a batch first', campaigns: {} })
        }
      } catch (e) {
        res.status(500).json({ error: e.message })
      }
    })

    // Hardware profile
    app.get(`${prefix}/profile`, async (req, res) => {
      const forceRefresh = req.query.refresh === 'true'
      if (forceRefresh) {
        this.hardwareProfile = await detectProfile({ forceRefresh: true })
      }
      res.json(this.hardwareProfile || getCachedProfile() || { error: 'No profile detected' })
    })

    // ── Encrypted vaults (`iris hive vaults …`) ──
    // Behind the same bridge auth as every other route here. The daemon owns vaults because a
    // passphrase vault's key lives only in THIS process's memory after unlock. Responses carry
    // summaries only — never contents, never object names.
    {
      const vaultRoutes = require('../lib/vault-routes')
      vaultRoutes.mount(app, prefix, { cloud: () => this.cloud, nodeId: () => this.nodeId })
    }

    // Pause — kill switch (user sovereignty)
    app.post(`${prefix}/pause`, (req, res) => {
      this.pause('manual')
      res.json({ status: 'paused', reason: 'manual' })
    })

    // Resume
    app.post(`${prefix}/resume`, (req, res) => {
      this.resume()
      res.json({ status: 'active', reason: null })
    })

    // A2A Ingest — receive data from peer nodes
    app.post(`${prefix}/ingest`, (req, res) => {
      const { source_node, source_task_id, data, label } = req.body

      if (!data) {
        return res.status(400).json({ error: 'Missing "data" field' })
      }

      const payload = {
        received_at: new Date().toISOString(),
        source_node: source_node || 'unknown',
        source_task_id: source_task_id || null,
        label: label || 'a2a-payload',
        data
      }

      // Store in memory buffer
      this.ingestBuffer.push(payload)

      // Also persist to disk for task access
      const ingestDir = path.join(this.config.dataDir, 'a2a-ingest')
      if (!fs.existsSync(ingestDir)) fs.mkdirSync(ingestDir, { recursive: true })
      const filename = `${label || 'payload'}-${Date.now()}.json`
      fs.writeFileSync(
        path.join(ingestDir, filename),
        JSON.stringify(payload, null, 2)
      )

      console.log(`[a2a] Received from ${source_node}: ${label || 'data'} (${JSON.stringify(data).length} bytes)`)

      res.json({
        status: 'received',
        node: this.nodeName,
        filename,
        buffer_size: this.ingestBuffer.length
      })
    })

    // List ingested payloads
    app.get(`${prefix}/ingest`, (req, res) => {
      res.json({
        count: this.ingestBuffer.length,
        payloads: this.ingestBuffer.slice(-20) // last 20
      })
    })

    // Clear ingest buffer
    app.delete(`${prefix}/ingest`, (req, res) => {
      const count = this.ingestBuffer.length
      this.ingestBuffer = []
      res.json({ cleared: count })
    })

    // Active sessions on this node (served from heartbeat cache)
    app.get(`${prefix}/sessions`, (req, res) => {
      res.json({
        node_id: this.nodeId,
        node_name: this.nodeName,
        sessions: this._cachedSessions || [],
        updated_at: new Date().toISOString()
      })
    })

    // ─── Machine Drive (Mini-Dropbox File Browser) ─────────────────
    // Browse, download, and upload files on this machine's workspace.
    // The "Drive" tab in the Hive UI hits these endpoints.

    // List files in a directory (defaults to workspace root)
    app.get(`${prefix}/files`, (req, res) => {
      const requestedPath = req.query.path || '/'
      const baseDir = this.config.dataDir
      const fullPath = path.resolve(baseDir, requestedPath.replace(/^\//, ''))

      // Security: prevent path traversal outside data dir
      if (!fullPath.startsWith(path.resolve(baseDir))) {
        return res.status(403).json({ error: 'Access denied' })
      }

      if (!fs.existsSync(fullPath)) {
        return res.status(404).json({ error: 'Path not found' })
      }

      const stats = fs.statSync(fullPath)

      if (stats.isFile()) {
        // Return file metadata + content for small files
        const size = stats.size
        const entry = {
          name: path.basename(fullPath),
          path: '/' + path.relative(baseDir, fullPath),
          type: 'file',
          size,
          modified: stats.mtime.toISOString()
        }

        if (size < 512 * 1024) {
          // Files under 512KB — include content inline
          entry.content = fs.readFileSync(fullPath, 'utf-8')
        }

        return res.json(entry)
      }

      // Directory listing
      const entries = fs.readdirSync(fullPath, { withFileTypes: true })
        .filter(e => !e.name.startsWith('.') || e.name === '.output')
        .map(e => {
          const entryPath = path.join(fullPath, e.name)
          const entryStats = fs.statSync(entryPath)
          return {
            name: e.name,
            path: '/' + path.relative(baseDir, entryPath),
            type: e.isDirectory() ? 'directory' : 'file',
            size: e.isDirectory() ? this._dirSize(entryPath) : entryStats.size,
            modified: entryStats.mtime.toISOString(),
            children: e.isDirectory()
              ? fs.readdirSync(entryPath).length
              : undefined
          }
        })
        .sort((a, b) => {
          // Directories first, then by name
          if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
          return a.name.localeCompare(b.name)
        })

      res.json({
        path: '/' + path.relative(baseDir, fullPath),
        type: 'directory',
        entries,
        total_size: entries.reduce((sum, e) => sum + (e.size || 0), 0),
        machine: this.nodeName
      })
    })

    // Download a file
    app.get(`${prefix}/files/download`, (req, res) => {
      const requestedPath = req.query.path
      if (!requestedPath) return res.status(400).json({ error: 'Missing path param' })

      const baseDir = this.config.dataDir
      const fullPath = path.resolve(baseDir, requestedPath.replace(/^\//, ''))

      if (!fullPath.startsWith(path.resolve(baseDir))) {
        return res.status(403).json({ error: 'Access denied' })
      }

      if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
        return res.status(404).json({ error: 'File not found' })
      }

      res.download(fullPath)
    })

    // Upload a file
    app.post(`${prefix}/files`, (req, res) => {
      const targetPath = req.query.path || '/'
      const filename = req.query.filename

      if (!filename) return res.status(400).json({ error: 'Missing filename param' })

      const baseDir = this.config.dataDir
      const dirPath = path.resolve(baseDir, targetPath.replace(/^\//, ''))

      if (!dirPath.startsWith(path.resolve(baseDir))) {
        return res.status(403).json({ error: 'Access denied' })
      }

      if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath, { recursive: true })
      }

      const filePath = path.join(dirPath, path.basename(filename))

      // Accept raw body or JSON content
      if (req.body && req.body.content) {
        fs.writeFileSync(filePath, req.body.content, 'utf-8')
      } else {
        // Collect raw body
        const chunks = []
        req.on('data', chunk => chunks.push(chunk))
        req.on('end', () => {
          fs.writeFileSync(filePath, Buffer.concat(chunks))
        })
      }

      console.log(`[files] Uploaded: ${path.basename(filename)} → ${filePath}`)
      res.json({
        status: 'uploaded',
        path: '/' + path.relative(baseDir, filePath),
        machine: this.nodeName
      })
    })

    // Delete a file or directory
    app.delete(`${prefix}/files`, (req, res) => {
      const requestedPath = req.query.path
      if (!requestedPath) return res.status(400).json({ error: 'Missing path param' })

      const baseDir = this.config.dataDir
      const fullPath = path.resolve(baseDir, requestedPath.replace(/^\//, ''))

      if (!fullPath.startsWith(path.resolve(baseDir))) {
        return res.status(403).json({ error: 'Access denied' })
      }

      if (fullPath === path.resolve(baseDir)) {
        return res.status(403).json({ error: 'Cannot delete root' })
      }

      if (!fs.existsSync(fullPath)) {
        return res.status(404).json({ error: 'Not found' })
      }

      fs.rmSync(fullPath, { recursive: true, force: true })
      console.log(`[files] Deleted: ${requestedPath}`)
      res.json({ status: 'deleted', path: requestedPath })
    })

    // ─── Script Execution (atomic push + run) ─────────────────────────
    //
    // The body of this lived inline here, and tests/execute-script.test.js kept a hand-copied
    // duplicate of it that had already drifted. Both now share daemon/script-runner.js, which
    // also fixes the timeout: `spawn` without `detached` could only signal the direct child, so
    // a grandchild survived, held the stdout pipe open, and turned a 3s cap into 25s of measured
    // wall clock (2026-08-05). See that module's header for the full failure.
    app.post(`${prefix}/execute-script`, async (req, res) => {
      const { filename, content, args: scriptArgs, timeout_ms, persist, env: requestEnv } = req.body || {}

      const scriptsDir = path.join(this.config.dataDir, 'scripts')
      const timeout = clampTimeout(timeout_ms)

      console.log(`[execute-script] Running: ${filename} (timeout: ${timeout}ms, persist: ${!!persist})`)

      try {
        const result = await runScript({
          scriptsDir,
          filename,
          content,
          args: scriptArgs || [],
          timeoutMs: timeout_ms,
          persist: !!persist,
          // #58002: project env vars (from --project) are merged over the daemon's own env.
          env: requestEnv && typeof requestEnv === 'object' ? requestEnv : {}
        })

        console.log(`[execute-script] ${filename} → exit ${result.exit_code} (${result.duration_ms}ms)${result.timed_out ? ' [TIMEOUT]' : ''}`)

        res.json({ ...result, machine: this.nodeName })
      } catch (err) {
        res.status(err.statusCode || 500).json({ error: err.message })
      }
    })

    // ─── Schedule Management ──────────────────────────────────────────
    app.get(`${prefix}/schedules`, (req, res) => {
      if (!this.scheduleRegistry) return res.status(503).json({ error: 'Schedule registry not initialized' })
      res.json({ schedules: this.scheduleRegistry.list() })
    })

    app.post(`${prefix}/schedules`, (req, res) => {
      if (!this.scheduleRegistry) return res.status(503).json({ error: 'Schedule registry not initialized' })
      const { filename, cron, args } = req.body || {}
      if (!filename || !cron) return res.status(400).json({ error: 'filename and cron required' })
      try {
        const schedule = this.scheduleRegistry.add(filename, cron, args || [])
        res.json({ status: 'created', schedule })
      } catch (err) {
        res.status(400).json({ error: err.message })
      }
    })

    app.delete(`${prefix}/schedules/:id`, (req, res) => {
      if (!this.scheduleRegistry) return res.status(503).json({ error: 'Schedule registry not initialized' })
      try {
        const schedule = this.scheduleRegistry.remove(req.params.id)
        res.json({ status: 'removed', schedule })
      } catch (err) {
        res.status(404).json({ error: err.message })
      }
    })

    app.post(`${prefix}/schedules/:id/pause`, (req, res) => {
      if (!this.scheduleRegistry) return res.status(503).json({ error: 'Schedule registry not initialized' })
      try {
        const schedule = this.scheduleRegistry.pause(req.params.id)
        res.json({ status: 'paused', schedule })
      } catch (err) {
        res.status(404).json({ error: err.message })
      }
    })

    app.post(`${prefix}/schedules/:id/resume`, (req, res) => {
      if (!this.scheduleRegistry) return res.status(503).json({ error: 'Schedule registry not initialized' })
      try {
        const schedule = this.scheduleRegistry.resume(req.params.id)
        res.json({ status: 'resumed', schedule })
      } catch (err) {
        res.status(404).json({ error: err.message })
      }
    })

    // ─── PM2 Process Management ──────────────────────────────────────
    // List all PM2 processes
    app.get(`${prefix}/processes`, (req, res) => {
      try {
        const raw = execSync('pm2 jlist 2>/dev/null', { encoding: 'utf-8' })
        const procs = JSON.parse(raw).map(p => ({
          name: p.name,
          pm_id: p.pm_id,
          status: p.pm2_env?.status || 'unknown',
          cpu: p.monit?.cpu || 0,
          memory: p.monit?.memory || 0,
          uptime: p.pm2_env?.pm_uptime || null,
          restarts: p.pm2_env?.restart_time || 0,
          cwd: p.pm2_env?.pm_cwd || null
        }))
        res.json({ processes: procs, count: procs.length })
      } catch {
        res.json({ processes: [], count: 0 })
      }
    })

    // Stop a PM2 process
    app.post(`${prefix}/processes/:name/stop`, (req, res) => {
      try {
        execSync(`pm2 stop "${req.params.name}" && pm2 save`, { encoding: 'utf-8' })
        res.json({ status: 'stopped', name: req.params.name })
      } catch (err) {
        res.status(500).json({ error: `Failed to stop: ${err.message}` })
      }
    })

    // Restart a PM2 process
    app.post(`${prefix}/processes/:name/restart`, (req, res) => {
      try {
        execSync(`pm2 restart "${req.params.name}"`, { encoding: 'utf-8' })
        res.json({ status: 'restarted', name: req.params.name })
      } catch (err) {
        res.status(500).json({ error: `Failed to restart: ${err.message}` })
      }
    })

    // Delete a PM2 process
    app.delete(`${prefix}/processes/:name`, (req, res) => {
      try {
        execSync(`pm2 delete "${req.params.name}" && pm2 save`, { encoding: 'utf-8' })
        res.json({ status: 'deleted', name: req.params.name })
      } catch (err) {
        res.status(500).json({ error: `Failed to delete: ${err.message}` })
      }
    })

    // Get PM2 process logs (last N lines)
    app.get(`${prefix}/processes/:name/logs`, (req, res) => {
      const lines = parseInt(req.query.lines || '100', 10)
      try {
        const logs = execSync(`pm2 logs "${req.params.name}" --nostream --lines ${lines} 2>&1`, { encoding: 'utf-8' })
        res.json({ name: req.params.name, lines: logs })
      } catch (err) {
        res.status(500).json({ error: `Failed to get logs: ${err.message}` })
      }
    })

    // ── Calendar (READ) ─────────────────────────────────────────────
    /**
     * GET /api/calendar/events?start=YYYY-MM-DD&end=YYYY-MM-DD&calendar=<name>&limit=200
     * Read events from Apple Calendar.app via the Calendar.sqlitedb (~50ms).
     * No filters → returns events from -2 days to +14 days.
     */
    app.get(`${prefix}/api/calendar/events`, async (req, res) => {
      if (process.platform !== 'darwin') {
        return res.status(503).json({ error: 'Calendar is only available on macOS' })
      }

      const startStr = (req.query.start || req.query.start_date || '').toString().trim()
      const endStr = (req.query.end || req.query.end_date || '').toString().trim()
      const calendarFilter = (req.query.calendar || req.query.calendar_name || '').toString().trim()
      const limit = Math.max(1, Math.min(1000, parseInt(req.query.limit || '200', 10)))

      // Apple Cocoa epoch is 2001-01-01 (978307200 unix seconds)
      const COCOA_OFFSET = 978307200

      let startEpoch, endEpoch
      if (startStr) {
        const d = new Date(startStr)
        if (isNaN(d.getTime())) return res.status(400).json({ error: 'invalid start date' })
        startEpoch = Math.floor(d.getTime() / 1000) - COCOA_OFFSET
      } else {
        startEpoch = Math.floor(Date.now() / 1000) - (2 * 86400) - COCOA_OFFSET
      }
      if (endStr) {
        const d = new Date(endStr)
        if (isNaN(d.getTime())) return res.status(400).json({ error: 'invalid end date' })
        endEpoch = Math.floor(d.getTime() / 1000) - COCOA_OFFSET
      } else {
        endEpoch = Math.floor(Date.now() / 1000) + (14 * 86400) - COCOA_OFFSET
      }

      const calendarDbPath = path.join(process.env.HOME, 'Library', 'Calendars', 'Calendar.sqlitedb')
      const calFilterEscaped = calendarFilter.replace(/'/g, "''")

      const sql = `
SELECT
  datetime(ci.start_date + ${COCOA_OFFSET}, 'unixepoch', 'localtime') AS starts,
  datetime(ci.end_date + ${COCOA_OFFSET}, 'unixepoch', 'localtime') AS ends,
  ci.all_day AS all_day,
  COALESCE(c.title, '') AS calendar,
  COALESCE(ci.summary, '') AS title,
  COALESCE(ci.description, '') AS description,
  COALESCE(l.title, '') AS location,
  COALESCE(ci.url, '') AS url
FROM CalendarItem ci
LEFT JOIN Calendar c ON ci.calendar_id = c.ROWID
LEFT JOIN Location l ON ci.location_id = l.ROWID
WHERE ci.start_date IS NOT NULL
  AND ci.summary IS NOT NULL
  AND ci.start_date >= ${startEpoch}
  AND ci.start_date <= ${endEpoch}
  ${calendarFilter ? `AND c.title LIKE '%${calFilterEscaped}%'` : ''}
ORDER BY ci.start_date ASC
LIMIT ${limit}
`.trim()

      try {
        const result = await new Promise((resolve, reject) => {
          const { execFile } = require('child_process')
          execFile(
            '/usr/bin/sqlite3',
            ['-readonly', '-json', '-bail', calendarDbPath, sql],
            { timeout: 10000, maxBuffer: 5 * 1024 * 1024 },
            (err, stdout, stderr) => {
              if (err) {
                const msg = (stderr || err.message || '').trim()
                if (msg.includes('unable to open') || msg.includes('authorization denied')) {
                  // "Grant Full Disk Access to the daemon process" named no binary and no
                  // steps, so it was read as "grant it to Terminal", which does nothing here
                  // (#184935). tccFixOneLine names the executable launchd actually runs.
                  return reject(new Error(`Cannot read Calendar.sqlitedb — ${tccFixOneLine()}`))
                }
                return reject(new Error(`sqlite3: ${msg.slice(0, 300)}`))
              }
              try {
                resolve(stdout.trim() ? JSON.parse(stdout) : [])
              } catch (parseErr) {
                reject(new Error(`sqlite3 JSON parse: ${parseErr.message}`))
              }
            }
          )
        })

        res.json({
          events: result,
          count: result.length,
          start: startStr || 'now-2d',
          end: endStr || 'now+14d',
          calendar: calendarFilter || null,
        })
      } catch (err) {
        console.error(`[calendar/events] Failed: ${err.message}`)
        res.status(500).json({ error: err.message })
      }
    })

    /**
     * GET /api/calendar/list — list all calendars on this Mac
     */
    app.get(`${prefix}/api/calendar/list`, async (req, res) => {
      if (process.platform !== 'darwin') {
        return res.status(503).json({ error: 'Calendar is only available on macOS' })
      }

      const calendarDbPath = path.join(process.env.HOME, 'Library', 'Calendars', 'Calendar.sqlitedb')

      try {
        const result = await new Promise((resolve, reject) => {
          const { execFile } = require('child_process')
          execFile(
            '/usr/bin/sqlite3',
            ['-readonly', '-json', '-bail', calendarDbPath, 'SELECT ROWID, title, color FROM Calendar WHERE title IS NOT NULL ORDER BY title'],
            { timeout: 5000 },
            (err, stdout, stderr) => {
              if (err) return reject(new Error((stderr || err.message).slice(0, 300)))
              try { resolve(stdout.trim() ? JSON.parse(stdout) : []) }
              catch (e) { reject(e) }
            }
          )
        })
        res.json({ calendars: result, count: result.length })
      } catch (err) {
        res.status(500).json({ error: err.message })
      }
    })

    // ── Files (whole-disk search, #188665) ──────────────────────────
    // GET /api/files/search?q=&limit= — operator key required, honours hive_search.files=false,
    // patient-data guard applied. `iris hive search` reaches it over ssh on the owner's mesh.
    require('./file-search-policy').mount(app, prefix)

    // ── Apps (search + launch) ──────────────────────────────────────
    /**
     * GET /api/apps/search?query=<name>&limit=20
     * Find installed Mac apps via Spotlight.
     */
    app.get(`${prefix}/api/apps/search`, async (req, res) => {
      if (process.platform !== 'darwin') {
        return res.status(503).json({ error: 'App search is only available on macOS' })
      }

      const query = (req.query.query || req.query.name || '').toString().trim()
      const limit = Math.max(1, Math.min(100, parseInt(req.query.limit || '20', 10)))

      if (!query) {
        return res.status(400).json({ error: 'query param is required' })
      }

      // mdfind: find application bundles whose display name matches
      const queryEscaped = query.replace(/"/g, '\\"')
      const mdfindQuery = `kMDItemContentType == "com.apple.application-bundle" && kMDItemDisplayName == "*${queryEscaped}*"c`

      try {
        const stdout = await new Promise((resolve, reject) => {
          const { execFile } = require('child_process')
          execFile('/usr/bin/mdfind', [mdfindQuery], { timeout: 10000, maxBuffer: 5 * 1024 * 1024 }, (err, stdout, stderr) => {
            if (err) return reject(new Error((stderr || err.message).slice(0, 300)))
            resolve(stdout)
          })
        })

        const paths = stdout.split('\n').map((p) => p.trim()).filter(Boolean).slice(0, limit)
        const apps = paths.map((p) => ({
          name: path.basename(p, '.app'),
          path: p,
        }))

        res.json({ apps, count: apps.length, query })
      } catch (err) {
        console.error(`[apps/search] Failed: ${err.message}`)
        res.status(500).json({ error: err.message })
      }
    })

    /**
     * POST /api/apps/open
     * Body: { name?: string, path?: string, args?: string[] }
     * Launch a Mac app by name or absolute path.
     */
    app.post(`${prefix}/api/apps/open`, async (req, res) => {
      if (process.platform !== 'darwin') {
        return res.status(503).json({ error: 'App launch is only available on macOS' })
      }

      const { name, path: appPath, args } = req.body || {}

      if (!name && !appPath) {
        return res.status(400).json({ error: 'either name or path is required' })
      }

      const openArgs = []
      if (appPath) {
        openArgs.push(appPath)
      } else {
        openArgs.push('-a', name)
      }
      if (Array.isArray(args) && args.length > 0) {
        openArgs.push('--args', ...args.map((a) => String(a)))
      }

      try {
        await new Promise((resolve, reject) => {
          const { execFile } = require('child_process')
          execFile('/usr/bin/open', openArgs, { timeout: 10000 }, (err, stdout, stderr) => {
            if (err) return reject(new Error((stderr || err.message).slice(0, 300)))
            resolve(stdout)
          })
        })

        console.log(`[apps/open] Launched ${name || appPath}`)
        res.json({
          ok: true,
          launched: name || appPath,
          message: `Opened ${name || appPath}`,
        })
      } catch (err) {
        console.error(`[apps/open] Failed: ${err.message}`)
        res.status(500).json({ error: err.message })
      }
    })

    // ── Calendar Create Event (WRITE) ──────────────────────────────
    /**
     * POST /api/calendar/create-event
     * Body: { title, start_date, end_date, calendar_name?, location?, notes?, all_day? }
     * Creates a single event in Calendar.app via AppleScript (single event = fast).
     * Dates accept ISO 8601 ("2026-04-15T14:00:00") or "YYYY-MM-DD HH:MM".
     */
    app.post(`${prefix}/api/calendar/create-event`, async (req, res) => {
      if (process.platform !== 'darwin') {
        return res.status(503).json({ error: 'Calendar is only available on macOS' })
      }

      const { title, start_date, end_date, calendar_name, location, notes, all_day } = req.body || {}

      if (!title || !start_date || !end_date) {
        return res.status(400).json({ error: 'title, start_date, and end_date are required' })
      }

      // Parse dates → AppleScript-friendly format
      const parseDate = (s) => {
        const d = new Date(s.includes('T') || s.includes('Z') ? s : s.replace(' ', 'T'))
        if (isNaN(d.getTime())) return null
        return d
      }

      const startD = parseDate(String(start_date))
      const endD = parseDate(String(end_date))
      if (!startD || !endD) {
        return res.status(400).json({ error: 'invalid start_date or end_date format (use ISO 8601 or YYYY-MM-DD HH:MM)' })
      }

      // AppleScript date construction: build a date object via individual setters.
      // Important AppleScript quirks:
      //   - month must be a month constant (January..December), not an integer
      //   - day must be set BEFORE month (otherwise Feb 31 → March 3 etc.)
      const APPLESCRIPT_MONTHS = [
        'January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December',
      ]
      const buildDateLines = (varName, d) => {
        return [
          `set ${varName} to (current date)`,
          `set year of ${varName} to ${d.getFullYear()}`,
          `set day of ${varName} to 1`, // safe day before changing month
          `set month of ${varName} to ${APPLESCRIPT_MONTHS[d.getMonth()]}`,
          `set day of ${varName} to ${d.getDate()}`,
          `set hours of ${varName} to ${d.getHours()}`,
          `set minutes of ${varName} to ${d.getMinutes()}`,
          `set seconds of ${varName} to 0`,
        ].join('\n')
      }

      const escape = (s) => (s || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')
      const titleEsc = escape(title)
      const locationEsc = escape(location || '')
      const notesEsc = escape(notes || '')
      const calNameEsc = escape(calendar_name || '')

      // Calendar selection: named calendar if provided, otherwise first writable calendar
      const calendarLine = calendar_name
        ? `set targetCal to (first calendar whose title is "${calNameEsc}")`
        : `set targetCal to first calendar whose writable is true`

      const propsLines = [
        `summary:"${titleEsc}"`,
        `start date:startDate`,
        `end date:endDate`,
      ]
      if (location) propsLines.push(`location:"${locationEsc}"`)
      if (notes) propsLines.push(`description:"${notesEsc}"`)
      if (all_day) propsLines.push(`allday event:true`)

      const script = `
tell application "Calendar"
${buildDateLines('startDate', startD)}
${buildDateLines('endDate', endD)}
  ${calendarLine}
  set newEvent to make new event at end of events of targetCal with properties {${propsLines.join(', ')}}
  return uid of newEvent
end tell
`.trim()

      try {
        const stdout = await new Promise((resolve, reject) => {
          const { execFile } = require('child_process')
          execFile('/usr/bin/osascript', ['-e', script], { timeout: 30000, maxBuffer: 1 * 1024 * 1024 }, (err, stdout, stderr) => {
            if (err) {
              const msg = (stderr || err.message || '').trim()
              if (msg.includes('-1743') || msg.includes('not allowed')) {
                return reject(new Error('Calendar.app automation not authorized. Grant access in System Settings > Privacy > Automation.'))
              }
              return reject(new Error(`osascript: ${msg.slice(0, 300)}`))
            }
            resolve(stdout)
          })
        })

        const uid = stdout.trim()
        console.log(`[calendar/create-event] Created "${title}" (uid: ${uid})`)
        res.json({
          ok: true,
          uid,
          title,
          start_date: startD.toISOString(),
          end_date: endD.toISOString(),
          calendar: calendar_name || 'default writable',
          message: `Event "${title}" created`,
        })
      } catch (err) {
        console.error(`[calendar/create-event] Failed: ${err.message}`)
        res.status(500).json({ error: err.message })
      }
    })

    // ── Mail Draft (WRITE — no-send) ───────────────────────────────
    /**
     * POST /api/mail/draft
     * Create a draft email in Apple Mail.app — opens visible compose window
     * but does NOT send. User can review/edit/send manually.
     * Body: { to_email, to_name?, cc_email?, subject, body_text, attachments? }
     */
    app.post(`${prefix}/api/mail/draft`, async (req, res) => {
      if (process.platform !== 'darwin') {
        return res.status(503).json({ error: 'Apple Mail is only available on macOS' })
      }

      const { to_email, to_name, cc_email, subject, body_text, attachments } = req.body || {}

      if (!to_email || !subject || !body_text) {
        return res.status(400).json({ error: 'to_email, subject, and body_text are required' })
      }

      const escapeForAppleScript = (str) => (str || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')

      const escapedTo = escapeForAppleScript(to_email)
      const escapedName = escapeForAppleScript(to_name || to_email)
      const escapedSubject = escapeForAppleScript(subject)
      const escapedBody = escapeForAppleScript(body_text)

      // CC recipients (string or array)
      let ccLines = ''
      if (cc_email) {
        const ccAddresses = Array.isArray(cc_email) ? cc_email : [cc_email]
        ccLines = ccAddresses.map((addr) =>
          `  make new cc recipient at beginning of cc recipients of msg with properties {address:"${escapeForAppleScript(addr)}"}`
        ).join('\n')
      }

      // Attachments (array of absolute file paths)
      let attachmentLines = ''
      if (attachments && Array.isArray(attachments) && attachments.length > 0) {
        attachmentLines = attachments.map((fp) =>
          `  make new attachment with properties {file name:POSIX file "${escapeForAppleScript(fp)}"} at after the last paragraph of content of msg`
        ).join('\n')
      }

      // visible:true makes the compose window open so the user sees the draft.
      // We deliberately do NOT call `send msg` — the message stays as a draft.
      const script = `tell application "Mail"
  set msg to make new outgoing message with properties {subject:"${escapedSubject}", content:"${escapedBody}", visible:true}
  make new to recipient at beginning of to recipients of msg with properties {name:"${escapedName}", address:"${escapedTo}"}
${ccLines}
${attachmentLines}
  activate
end tell`

      try {
        await new Promise((resolve, reject) => {
          const { execFile } = require('child_process')
          execFile('/usr/bin/osascript', ['-e', script], { timeout: 20000 }, (err, stdout, stderr) => {
            if (err) {
              const msg = (stderr || err.message || '').trim()
              if (msg.includes('-1743') || msg.includes('not allowed')) {
                return reject(new Error(
                  'Mail.app automation not authorized. Grant access in System Settings > Privacy > Automation.'
                ))
              }
              return reject(new Error(`osascript: ${msg.slice(0, 300)}`))
            }
            resolve(stdout)
          })
        })

        console.log(`[apple-mail] Draft created for ${to_email}: ${subject}`)
        res.json({
          ok: true,
          provider: 'apple-mail',
          status: 'draft',
          to_email,
          cc_email: cc_email || null,
          subject,
          message: 'Draft opened in Mail.app — review and send manually',
        })
      } catch (err) {
        console.error(`[apple-mail] Draft failed: ${err.message}`)
        res.status(500).json({ error: `Apple Mail draft failed: ${err.message}` })
      }
    })

    // ── Mail accounts + send (daemon-only parity) ──────────────────
    //
    // WHY THESE ARE DUPLICATED FROM index.js. `bridgectl` runs index.js and `daemonctl` runs
    // daemon.js; they are ALTERNATIVES on the same port, and `iris daemon restart` — which
    // `iris upgrade` calls — starts the daemon. So in the topology users actually run,
    // /api/mail/send returned 404 and /api/mail/accounts did not exist: the comms router's
    // apple_mail channel worked only if somebody had manually started the full bridge.
    //
    // Measured, not assumed: after an `iris upgrade`, /api/mail/search answered 400 (present,
    // needs params) while /api/mail/send answered 404 (absent) on the same port.
    //
    // Better long-term is one route table shared by both entry points; duplicating a WRITE
    // endpoint is a real cost. But leaving the default process unable to send is a bigger one,
    // and the sender-resolution logic below is the CORRECTED version, so the two copies do not
    // disagree about the thing that was broken.

    /**
     * List Mail.app accounts and the addresses each can send from.
     *
     * DICTIONARY GOTCHA: `email addresses of acct` is a list of TEXT. `address of addr` throws
     * -1700, and iterating the list directly yields an un-coercible reference that also throws.
     * It must be materialised with `get` and indexed.
     */
    const listMailAccounts = async () => {
      const script = `tell application "Mail"
  set out to ""
  repeat with acct in accounts
    set addrs to (get email addresses of acct)
    if addrs is not missing value then
      repeat with i from 1 to (count of addrs)
        set out to out & (name of acct) & tab & (item i of addrs) & linefeed
      end repeat
    end if
  end repeat
  return out
end tell`

      const stdout = await new Promise((resolve, reject) => {
        const { execFile } = require('child_process')
        execFile('/usr/bin/osascript', ['-e', script], { timeout: 20000 }, (err, out, stderr) => {
          if (err) {
            const msg = (stderr || err.message || '').trim()
            if (msg.includes('-1743') || msg.includes('not allowed')) {
              return reject(new Error('Mail.app automation not authorized. Grant access in System Settings > Privacy & Security > Automation.'))
            }
            return reject(new Error(`osascript: ${msg.slice(0, 300)}`))
          }
          resolve(out)
        })
      })

      const byName = new Map()
      for (const line of String(stdout).split('\n')) {
        const [name, address] = line.split('\t')
        if (!name || !address) continue
        const key = name.trim()
        if (!byName.has(key)) byName.set(key, { name: key, addresses: [] })
        byName.get(key).addresses.push(address.trim())
      }

      return [...byName.values()]
    }

    app.get(`${prefix}/api/mail/accounts`, async (req, res) => {
      if (process.platform !== 'darwin') {
        return res.status(503).json({ error: 'Apple Mail is only available on macOS' })
      }
      try {
        const accounts = await listMailAccounts()
        res.json({ ok: true, accounts, addresses: accounts.flatMap((a) => a.addresses) })
      } catch (err) {
        res.status(500).json({ error: err.message })
      }
    })

    /**
     * POST /api/mail/send — WRITE. Sends real mail from the user's account.
     *
     * The sending account is resolved BEFORE anything is composed: an address Mail.app does not
     * have is a 422 naming the ones it does, never a silent send from the DEFAULT mailbox. A
     * message signed by one identity and delivered from another is what spoofing looks like to a
     * recipient and to a spam filter.
     */
    app.post(`${prefix}/api/mail/send`, async (req, res) => {
      if (process.platform !== 'darwin') {
        return res.status(503).json({ error: 'Apple Mail is only available on macOS' })
      }

      // Several To, CC and BCC, and a reply to one specific message (#191605) — the message and
      // its script are built by lib/mail-compose.js, shared with index.js and unit-tested there.
      const parsed = mailCompose.parseSendRequest(req.body)
      if (parsed.error) return res.status(400).json({ error: parsed.error })
      const m = parsed.message

      let senderAddress = null
      if (m.from) {
        let accounts
        try {
          accounts = await listMailAccounts()
        } catch (err) {
          return res.status(500).json({ error: `Could not read Mail.app accounts: ${err.message}` })
        }

        const wanted = m.from.trim().toLowerCase()
        const known = accounts.flatMap((a) => a.addresses)
        const match = known.find((a) => a.toLowerCase() === wanted)

        if (!match) {
          return res.status(422).json({
            error: `Mail.app has no account for "${m.from}", so this message would be sent from the default account instead — refusing.`,
            requested_from: m.from,
            available_addresses: known,
          })
        }
        senderAddress = match
      }

      const script = mailCompose.buildSendScript(m, senderAddress)

      try {
        await new Promise((resolve, reject) => {
          const { execFile } = require('child_process')
          execFile('/usr/bin/osascript', ['-e', script], { timeout: m.reply ? 90000 : 45000 }, (err, stdout, stderr) => {
            if (err) return reject(new Error((stderr || err.message || '').trim().slice(0, 300)))
            resolve(stdout)
          })
        })

        console.log(`[apple-mail] ${m.draft ? 'Drafted' : 'Sent'} to ${m.to.join(', ')}${m.reply ? ' (reply)' : ''}: ${m.subject}`)
        res.json({ ok: true, provider: 'apple-mail', mode: m.draft ? 'draft' : 'sent', to_email: m.to.join(', '), subject: m.subject, ...mailCompose.describeSent(m) })
      } catch (err) {
        console.error(`[apple-mail] Send failed: ${err.message}`)
        const notFound = /\(1404\)|not found in/.test(err.message)
        res.status(notFound ? 404 : 500).json({ error: `Apple Mail send failed: ${err.message}` })
      }
    })

    // What this bridge's /api/mail/send understands. A CLI asking for several To, a BCC or a
    // threaded reply checks this FIRST: an older bridge ignores fields it does not know, so it
    // would send an unthreaded mail to fewer people and report success.
    app.get(`${prefix}/api/mail/capabilities`, (req, res) => {
      res.json(mailCompose.CAPABILITIES)
    })

    // One message. A Mail index id (what /api/mail/search returns, what `iris mail read <id>`
    // sends) reads the index and the .emlx directly: envelope AND body, in milliseconds. An RFC
    // Message-ID (what a reply / reply-all is computed from) still goes through Mail.app.
    app.get(`${prefix}/api/mail/message`, async (req, res) => {
      if (process.platform !== 'darwin') {
        return res.status(503).json({ error: 'Apple Mail is only available on macOS' })
      }
      try {
        const mailMessage = require('../drivers/apple-mail-message')
        const out = mailMessage.isRowId(req.query.id)
          ? await mailMessage.readMessage(String(req.query.id).trim(), req.query.max_body)
          : await mailCompose.lookupMessage(require('child_process').execFile, req.query)
        res.status(out.status).json(out.body)
      } catch (err) {
        res.status(500).json({ error: err.message })
      }
    })

    // ── Mail + iMessage Search (READ) ──────────────────────────────
    // These endpoints provide read-only access to Apple Mail and iMessage
    // for the macOS integration. Available in daemon-only mode (no full
    // bridge required). SEND now lives here too — see the block above.

    /**
     * GET /api/imessage/search?handle=<email_or_phone>&days=14&limit=100
     * Read recent iMessages directly from ~/Library/Messages/chat.db
     */
    app.get(`${prefix}/api/imessage/search`, async (req, res) => {
      if (process.platform !== 'darwin') {
        return res.status(503).json({ error: 'iMessage search is only available on macOS' })
      }

      const handle = (req.query.handle || '').toString().trim()
      const days = Math.max(1, Math.min(365, parseInt(req.query.days || '14', 10)))
      const limit = Math.max(1, Math.min(500, parseInt(req.query.limit || '100', 10)))

      if (!handle) {
        return res.status(400).json({ error: 'handle query param is required (email or phone)' })
      }

      const isEmail = handle.includes('@')
      const digits = isEmail ? '' : handle.replace(/\D/g, '')
      const lower = handle.toLowerCase().replace(/'/g, "''")
      const chatDbPath = path.join(process.env.HOME, 'Library', 'Messages', 'chat.db')

      const sql = `
SELECT
  datetime(m.date/1000000000 + strftime('%s','2001-01-01'), 'unixepoch', 'localtime') AS ts,
  m.is_from_me AS from_me,
  COALESCE(h.id, '') AS sender,
  COALESCE(m.text, '') AS text
FROM message m
LEFT JOIN handle h ON h.ROWID = m.handle_id
WHERE (
  ${digits ? `REPLACE(REPLACE(REPLACE(REPLACE(h.id, '+', ''), '-', ''), ' ', ''), '(', '') LIKE '%${digits}%' OR ` : ''}
  LOWER(h.id) LIKE '%${lower}%'
)
  AND m.date > (strftime('%s','now','-${days} days') - strftime('%s','2001-01-01')) * 1000000000
  AND m.text IS NOT NULL
ORDER BY m.date DESC
LIMIT ${limit}
`.trim()

      try {
        const result = await new Promise((resolve, reject) => {
          const { execFile } = require('child_process')
          execFile(
            '/usr/bin/sqlite3',
            ['-readonly', '-json', '-bail', chatDbPath, sql],
            { timeout: 15000, maxBuffer: 5 * 1024 * 1024 },
            (err, stdout, stderr) => {
              if (err) {
                const msg = (stderr || err.message || '').trim()
                if (msg.includes('unable to open') || msg.includes('authorization denied')) {
                  // macOS refused this daemon: IRIS Desktop reads it under its own grant (2026-12-11).
                  const tcc = `Cannot read chat.db — ${tccFixOneLine()}`
                  const { queryViaIris, deniedEverywhere } = require('../lib/iris-store-read')
                  return queryViaIris('imessage', sql).then(resolve, (e) => reject(deniedEverywhere(tcc, e)))
                }
                return reject(new Error(`sqlite3: ${msg.slice(0, 300)}`))
              }
              try {
                resolve(stdout.trim() ? JSON.parse(stdout) : [])
              } catch (parseErr) {
                reject(new Error(`sqlite3 JSON parse: ${parseErr.message}`))
              }
            }
          )
        })

        res.json({ messages: result, count: result.length, handle, days })
      } catch (err) {
        console.error(`[imessage/search] Failed: ${err.message}`)
        res.status(500).json({ error: err.message })
      }
    })

    /**
     * GET /api/mail/search?from=<sender>&days=14&limit=20&include_body=1
     * Search Apple Mail by sender using the Envelope Index sqlite db.
     * 100x faster than AppleScript — instant results from the Mail.app index.
     *
     * Bodies are NOT in the index — they live in .emlx files on disk.
     * If include_body=1, we read each .emlx and extract a snippet.
     */
    app.get(`${prefix}/api/mail/search`, async (req, res) => {
      if (process.platform !== 'darwin') {
        return res.status(503).json({ error: 'Mail search is only available on macOS' })
      }

      const from = (req.query.from || '').toString().trim()
      const days = Math.max(1, Math.min(365, parseInt(req.query.days || '14', 10)))
      const limit = Math.max(1, Math.min(100, parseInt(req.query.limit || '20', 10)))
      const includeBody = req.query.include_body === '1' || req.query.include_body === 'true'

      if (!from) {
        return res.status(400).json({ error: 'from query param is required (email or name substring)' })
      }

      // Locate the Envelope Index — try V10 first, fall back to V9, V8
      const mailRoot = path.join(process.env.HOME, 'Library', 'Mail')
      let envelopePath = null
      try {
        for (const v of ['V10', 'V9', 'V8']) {
          const candidate = path.join(mailRoot, v, 'MailData', 'Envelope Index')
          if (fs.existsSync(candidate)) {
            envelopePath = candidate
            break
          }
        }
      } catch { /* ignore */ }

      if (!envelopePath) {
        return res.status(503).json({ error: 'Apple Mail Envelope Index not found. Is Mail.app set up?' })
      }

      const fromEscaped = from.replace(/'/g, "''")
      const cutoffEpoch = Math.floor(Date.now() / 1000) - (days * 86400)

      // Note: Mail caches a summary preview in the `summaries` table — much
      // faster than parsing .emlx files. We always fetch it but only return
      // it as `body` when include_body=1.
      const sql = `
SELECT
  m.ROWID AS id,
  mb.url AS mailbox,
  datetime(m.date_received, 'unixepoch', 'localtime') AS ts,
  a.address AS email,
  a.comment AS name,
  s.subject AS subject,
  COALESCE(sum.summary, '') AS body
FROM messages m
JOIN addresses a ON m.sender = a.ROWID
JOIN subjects s ON m.subject = s.ROWID
LEFT JOIN summaries sum ON m.summary = sum.ROWID
LEFT JOIN mailboxes mb ON mb.ROWID = m.mailbox
WHERE (a.address LIKE '%${fromEscaped}%' OR a.comment LIKE '%${fromEscaped}%')
  AND m.date_received > ${cutoffEpoch}
ORDER BY m.date_received DESC
LIMIT ${limit}
`.trim()

      try {
        const result = await new Promise((resolve, reject) => {
          const { execFile } = require('child_process')
          execFile(
            '/usr/bin/sqlite3',
            ['-readonly', '-json', '-bail', envelopePath, sql],
            { timeout: 10000, maxBuffer: 5 * 1024 * 1024 },
            (err, stdout, stderr) => {
              if (err) {
                const msg = (stderr || err.message || '').trim()
                if (msg.includes('unable to open') || msg.includes('authorization denied')) {
                  // macOS refused this daemon: IRIS Desktop reads it under its own grant (2026-12-11).
                  const tcc = `Cannot read Mail Envelope Index — ${tccFixOneLine()}`
                  const { queryViaIris, deniedEverywhere } = require('../lib/iris-store-read')
                  return queryViaIris('mail', sql).then(resolve, (e) => reject(deniedEverywhere(tcc, e)))
                }
                return reject(new Error(`sqlite3: ${msg.slice(0, 300)}`))
              }
              try {
                resolve(stdout.trim() ? JSON.parse(stdout) : [])
              } catch (parseErr) {
                reject(new Error(`sqlite3 JSON parse: ${parseErr.message}`))
              }
            }
          )
        })

        const maxBody = Math.max(200, Math.min(10000, parseInt(req.query.max_body || '4000', 10) || 4000))
        const { bodyFor } = require('../drivers/apple-mail-message')
        const messages = await Promise.all(result.map(async (row) => {
          // The body comes from the .emlx. The `summaries` preview was used before: it is empty
          // until Mail builds one, so a search with include_body=1 often came back with no text.
          const read = includeBody ? await bodyFor(row.id, row.mailbox, maxBody) : null
          return {
            id: row.id == null ? null : Number(row.id),
            date: row.ts || '',
            sender: row.name ? `${row.name} <${row.email}>` : row.email,
            subject: row.subject || '',
            body: read ? (read.text ?? (row.body || '').slice(0, maxBody)) : '',
            ...(read && read.error ? { body_error: read.error } : {}),
          }
        }))

        res.json({ messages, count: messages.length, from, days })
      } catch (err) {
        console.error(`[mail/search] Failed: ${err.message}`)
        res.status(500).json({ error: err.message })
      }
    })

    // Mesh networking routes (offline/LAN peer-to-peer)
    this._registerMeshRoutes(app, prefix)

    // ─── A2A Protocol (Agent-to-Agent) ──────────────────────────────
    // Standard protocol for agent interoperability (a2a-protocol.org).
    // Mounts on the PARENT app (not prefixed) so /.well-known/agent.json
    // is at the root, and /a2a handles JSON-RPC + REST task operations.
    const parentApp = useEmbedded ? this.externalApp : app
    try {
      const { DefaultRequestHandler, InMemoryTaskStore } = require('@a2a-js/sdk/server')
      const { A2AExpressApp } = require('@a2a-js/sdk/server/express')

      const a2aExecutor = new IrisA2AExecutor(this.executor, this.cloud)
      const a2aTaskStore = new InMemoryTaskStore()
      const agentCard = buildAgentCard(this.nodeName, this.nodeId)
      const a2aHandler = new DefaultRequestHandler(agentCard, a2aTaskStore, a2aExecutor)
      const a2aApp = new A2AExpressApp(a2aHandler)

      a2aApp.setupRoutes(parentApp, '/a2a')

      console.log(`[a2a] A2A protocol mounted: /a2a/.well-known/agent.json + /a2a (JSON-RPC)`)
    } catch (err) {
      console.warn(`[a2a] A2A protocol not available: ${err.message} (install @a2a-js/sdk to enable)`)
    }

    // In embedded mode, routes are already mounted on the bridge — no new server needed
    if (useEmbedded) {
      console.log(`[daemon] Daemon endpoints mounted at /daemon/* on bridge server`)
      console.log(`[daemon] Endpoints: /daemon/health /daemon/queue /daemon/capacity /daemon/pause /daemon/resume /daemon/sessions /daemon/files /daemon/processes`)
      return Promise.resolve()
    }

    return new Promise((resolve) => {
      const bindHost = process.env.BRIDGE_BIND_HOST || '127.0.0.1'
      this.a2aServer = app.listen(a2aPort, bindHost, () => {
        console.log(`[a2a] HTTP server listening on :${a2aPort}`)
        console.log(`[a2a] Endpoints: /health /capacity /profile /pause /resume /ingest /files /processes /a2a`)
        resolve()
      })

      this.a2aServer.on('error', (err) => {
        if (err.code === 'EADDRINUSE') {
          console.log(`[a2a] Port ${a2aPort} already in use (bridge is running?)`)
          console.log(`[a2a] Tip: Use "npm run bridge" instead — it runs both bridge + daemon on one port`)
          console.log(`[a2a] Continuing without A2A server — daemon will still heartbeat and execute tasks`)
          this.a2aServer = null
          resolve()
        } else {
          throw err
        }
      })
    })
  }

  /** Slots this node runs at once. ONE setting, read by the capacity check AND the heartbeat — they had
   *  separate defaults (4 enforced, 3 reported), so the server and the node disagreed about room. */
  _maxConcurrent () {
    const n = parseInt(process.env.MAX_CONCURRENT || '3', 10)
    return Number.isFinite(n) && n > 0 ? n : 3
  }

  async handleTaskDispatched (event) {
    const ts = new Date().toLocaleTimeString('en-US', { hour12: true, hour: '2-digit', minute: '2-digit', second: '2-digit' })
    console.log(`[daemon] [${ts}] Task dispatched: ${event.task_id} — "${event.title}"`)

    // ── Dedup: skip duplicate Pusher events for the same task_id within 60s window
    const DEDUP_COOLDOWN_MS = 60 * 1000 // 60 seconds
    const lastSeen = this.recentlySeenTasks.get(event.task_id)
    if (lastSeen && (Date.now() - lastSeen) < DEDUP_COOLDOWN_MS) {
      console.log(`[daemon] DEDUP: Task ${event.task_id.substring(0, 8)} already received ${Math.round((Date.now() - lastSeen) / 1000)}s ago — ignoring duplicate Pusher event`)
      return
    }
    this.recentlySeenTasks.set(event.task_id, Date.now())
    // Clean up old dedup entries (> 5 min)
    for (const [id, time] of this.recentlySeenTasks) {
      if (Date.now() - time > 300 * 1000) this.recentlySeenTasks.delete(id)
    }

    // Also skip if this task is already running in the executor
    if (this.executor && this.executor.runningTasks.has(event.task_id)) {
      console.log(`[daemon] DEDUP: Task ${event.task_id.substring(0, 8)} already running in executor — ignoring`)
      return
    }

    // ── Dedup: skip tasks we already rejected recently (prevents heartbeat doom loops)
    const REJECT_COOLDOWN_MS = 5 * 60 * 1000 // 5 minutes
    const lastRejected = this.recentlyRejectedTasks.get(event.task_id)
    if (lastRejected && (Date.now() - lastRejected) < REJECT_COOLDOWN_MS) {
      console.log(`[daemon] SKIP: Task ${event.task_id.substring(0, 8)} was rejected ${Math.round((Date.now() - lastRejected) / 1000)}s ago — ignoring`)
      return
    }
    // Clean up old entries (> 10 min)
    for (const [id, time] of this.recentlyRejectedTasks) {
      if (Date.now() - time > 10 * 60 * 1000) this.recentlyRejectedTasks.delete(id)
    }

    // Track immediately so heartbeat includes this task (prevents orphan race condition)
    this.pendingTaskIds.add(event.task_id)

    // Pre-flight checks (singleton + browser count) run AFTER task fetch
    // because Pusher events don't include task.type — see post-fetch checks below.

    const isBrowserTask = false // lock disabled — max concurrent handles throttling

    // At capacity: DEFER, don't fail. The task stays dispatched on the server and this daemon picks
    // it up itself at the first heartbeat with a free slot (the pending poll, #187457) — or the
    // server's orphan path routes it elsewhere. It used to be reported failed with "Will retry on next
    // schedule", which nothing did, and its id was refused for 5 minutes. Forget we saw it, so the
    // re-delivery is not dropped as a duplicate.
    //
    // #191558 — the check and the reservation are ONE synchronous step. It used to count only
    // executor.runningTasks, which a task enters after two network round trips (fetch, accept), so
    // eight deliveries arriving together all counted 0 running and all started: a 3-slot node ran
    // 5 at once. A task holds its slot from here until it has finished (the finally below).
    const MAX_CONCURRENT = this._maxConcurrent()
    const activeTasks = this._slotsInUse()
    if (activeTasks >= MAX_CONCURRENT) {
      console.log(`[daemon] Deferring task ${event.task_id} — ${activeTasks}/${MAX_CONCURRENT} slots busy; it will be picked up when one frees`)
      this.pendingTaskIds.delete(event.task_id)
      this.recentlySeenTasks.delete(event.task_id)
      return
    }
    if (!this._admitted) this._admitted = new Set()
    this._admitted.add(event.task_id)

    // Reject if paused or hibernating
    if (this.paused) {
      console.log(`[daemon] Rejecting task ${event.task_id} — node is ${this.pauseReason === 'battery' ? 'hibernating (battery)' : 'paused'}`)
      this.pendingTaskIds.delete(event.task_id)
      try {
        await this.cloud.submitResult(event.task_id, {
          status: 'failed',
          error: `Node ${this.pauseReason === 'battery' ? 'hibernating (on battery)' : 'paused by user'}`
        })
      } catch { /* best effort */ }
      return
    }

    // Stage timing for the dispatch→pickup leg.
    //
    // NodeTask's DB timestamps are second-granularity, so they can only say "about a
    // second" — useless for deciding whether the cost is the network, the preamble, or
    // the work. These marks are millisecond and are emitted for every task, because the
    // question "where did the latency go" has now been asked three times this sprint and
    // each time the answer had to be re-derived from scratch.
    const _t = { evt: Date.now() }

    // Start the accept round trip NOW, in parallel with the fetch below.
    //
    // These were serial, and each is a full HTTPS round trip from this laptop to
    // Railway. Measured: fetch 160-222ms, accept 148-161ms — ~320ms of dispatch cost
    // before any work begins, which on an interactive read exceeds the read itself
    // (6ms warm). Nothing in accept depends on the fetched payload; both are keyed only
    // on task_id, so overlapping them is free.
    //
    // Kicked off before the try so a rejection can never escape as an unhandled
    // rejection; it is awaited (and its errors interpreted) at the original point below.
    const acceptPromise = this.cloud.acceptTask(event.task_id, { arrived_at: new Date(_t.evt).toISOString() }).catch((e) => e)

    try {
      // Fetch full task details (retry with backoff — Pusher event can arrive before DB commit)
      let task
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          task = await this.cloud.fetchTask(event.task_id)
          break
        } catch (fetchErr) {
          if (attempt < 2 && fetchErr.message?.includes('404')) {
            console.log(`[daemon] Task fetch retry ${attempt + 1}/3 (waiting for DB commit)...`)
            await new Promise(r => setTimeout(r, (attempt + 1) * 1000))
          } else {
            throw fetchErr
          }
        }
      }

      // #187918: mark a PHI task the moment we know it, BEFORE any report about it can go out —
      // the refusals, the expiry and the delivery-contract replay below all submit results too,
      // and a replay carries the earlier run's full stdout.
      if (task && isPhiTask(task)) {
        this.cloud.markPhiTask(event.task_id, path.join(this.workspaces.tasksDir, String(event.task_id)))
      }

      // Singleton / resource exclusion + browser concurrency are enforced in ONE place:
      // the executor's AdmissionGate (executor.execute → gate.admit). It derives "is this
      // resource busy?" from the live runningTasks map reconciled against tmux, so a task
      // here flows straight through to the gate, which runs / queues / dedups / rejects it.
      // No duplicate daemon-side singleton check (that was the leaky, divergent copy).

      _t.fetched = Date.now()

      // Accept was started in parallel above; collect it here. Same semantics as before
      // — "already running" is tolerated, anything else still aborts the task.
      const acceptErr = await acceptPromise
      if (acceptErr instanceof Error && isExpiredRefusal(acceptErr)) {
        // The server refused it as LATE and has already marked it expired. Reporting a failure
        // now would overwrite the truer status, so drop it quietly (#187568).
        console.log(`[daemon] Task ${event.task_id} arrived after its deadline — expired on the server, not running it`)
        return
      }
      // #184886 — the platform already ENDED it (cancelled while the push was in flight). The
      // "422 → proceed" tolerance below would have run it anyway.
      const endedAs = acceptErr instanceof Error ? endedAtAccept(acceptErr) : null
      if (endedAs) {
        console.log(`[daemon] Task ${event.task_id} is already ${endedAs} on the platform — not running it`)
        return
      }
      if (acceptErr instanceof Error) {
        if (acceptErr.message?.includes('running') || acceptErr.message?.includes('422')) {
          console.log('[daemon] Task already running — proceeding with execution')
        } else {
          throw acceptErr
        }
      } else {
        console.log(`[daemon] Accepted task: ${event.task_id}`)
      }

      // ── REFUSE WORK ADDRESSED TO A DIFFERENT MACHINE (#182312) ──────────────────
      //
      // Measured 2026-08-24: a task dispatched to MacBookPro executed here. The whole value
      // of the Hive is "route it to the machine that HAS something" — a permission, a file, a
      // signed-in browser — and a task that lands elsewhere does not error, it returns an
      // EMPTY result, which is a legitimate-looking answer to most queries.
      //
      // The daemon knows the answer, so it checks rather than trusting delivery. If we do not
      // know our own id we refuse too, and say so: a daemon that cannot tell whether the work
      // is addressed to it should idle loudly, never guess.
      const targetNodeId = task?.node_id ?? task?.node?.id ?? null
      if (targetNodeId) {
        if (!this.nodeId) {
          console.error(`[daemon] REFUSING task ${event.task_id} — this daemon does not know its own node_id, so it cannot tell whether the task is addressed to it (#182312)`)
          this.pendingTaskIds.delete(event.task_id)
          try {
            await this.cloud.submitResult(event.task_id, {
              status: 'failed',
              error: 'Node identity unknown — refusing work rather than running it on an unverified machine (#182312)'
            })
          } catch { /* best effort */ }
          return
        }
        if (String(targetNodeId) !== String(this.nodeId)) {
          console.error(`[daemon] REFUSING task ${event.task_id} — addressed to node ${targetNodeId}, this is ${this.nodeId} (#182312)`)
          this.pendingTaskIds.delete(event.task_id)
          this.recentlyRejectedTasks.set(event.task_id, Date.now())
          try {
            await this.cloud.submitResult(event.task_id, {
              status: 'failed',
              error: `Task addressed to node ${targetNodeId} but reached node ${this.nodeId}. Refused — running it here would answer from the wrong machine (#182312).`
            })
          } catch { /* best effort */ }
          return
        }
      }

      // ── THE DELIVERY CONTRACT, NODE SIDE (#187568) ───────────────────────────────
      // Late by this machine's clock → report expired, never start it. A key that already
      // completed here → replay its result instead of running the work a second time. A key
      // running here right now → leave the twin alone.
      const verdict = decide(task, this.keyLedger)
      if (verdict.action === 'expire') {
        console.log(`[daemon] Task ${event.task_id} is past its deadline (${task.not_after}) by this machine's clock — reporting expired, not running it`)
        await this.cloud.submitResult(event.task_id, { status: 'expired', error: `Past its deadline (${task.not_after}) by this machine's clock when it was about to start.` })
        return
      }
      if (verdict.action === 'replay') {
        console.log(`[daemon] Task ${event.task_id} key '${task.idempotency_key}' already completed here as ${verdict.entry.task_id} — replaying that result, not re-running`)
        const stored = verdict.entry.result || { status: 'completed' }
        await this.cloud.submitResult(event.task_id, { ...stored, metadata: { ...(stored.metadata || {}), replayed_from_task: verdict.entry.task_id } })
        return
      }
      if (verdict.action === 'skip') {
        console.log(`[daemon] Task ${event.task_id} key '${task.idempotency_key}' is already running here as ${verdict.entry.task_id} — not starting a twin`)
        await this.cloud.submitResult(event.task_id, { status: 'skipped', error: `The same key is already running on this machine as task ${verdict.entry.task_id}.` })
        return
      }
      if (task.idempotency_key) {
        this.keyLedger.begin(task.idempotency_key, task.id)
        this._keyByTask.set(task.id, task.idempotency_key)
      }

      // Tag source for tmux ledger tracking
      task._source = 'pusher'
      _t.accepted = Date.now()

      if (this._cancelBeforeStart && this._cancelBeforeStart.delete(String(task.id))) {
        console.log(`[daemon] Task ${event.task_id} was cancelled before it started — not running it`)
        return
      }

      // Started and not yet reported on — on disk, so a restart can say what it interrupted.
      if (this.inflight) this.inflight.add(task.id)

      // Execute (executor.runningTasks will track it from here)
      await this.executor.execute(task)

      _t.done = Date.now()
      // Two SERIAL round trips to the cloud (fetchTask, acceptTask) run before any work
      // starts. On an interactive read they can cost more than the read itself, so print
      // the split rather than a single total that hides which leg is expensive.
      console.log(
        `[timing] ${task.type} ${String(event.task_id).substring(0, 8)}  ` +
        `fetch=${_t.fetched - _t.evt}ms  accept=${_t.accepted - _t.fetched}ms  ` +
        `exec=${_t.done - _t.accepted}ms  total=${_t.done - _t.evt}ms`,
      )

      // A2A: Forward result to peer if configured
      if (task.config?.destination === 'peer' && task.config?.peer_endpoint) {
        await this.forwardToPeer(task)
      }
    } catch (err) {
      console.error(`[daemon] Task ${event.task_id} failed:`, err.message)
      try {
        await this.cloud.submitResult(event.task_id, {
          status: 'failed',
          error: err.message
        })
      } catch { /* best effort */ }
    } finally {
      this.pendingTaskIds.delete(event.task_id)
      if (this._admitted) this._admitted.delete(event.task_id)
    }
  }

  /** Slots taken: tasks running ∪ tasks admitted and still on their way to the executor (#191558). */
  _slotsInUse () {
    const ids = new Set(this._admitted || [])
    if (this.executor) for (const id of this.executor.runningTasks.keys()) ids.add(id)
    return ids.size
  }

  /**
   * A task was cancelled on the platform (#184886). The push carries no authority — anyone who can
   * publish to the channel could send one — so the task is re-read over this node's authenticated
   * API and stopped only if the platform says it has ended.
   */
  async handleTaskCancelled (event) {
    const id = event && event.task_id ? String(event.task_id) : null
    if (!id || !this.executor) return false
    const here = this.executor.runningTasks.has(id) || (this.executor.gate && this.executor.gate.isQueued && this.executor.gate.isQueued(id)) || this.pendingTaskIds.has(id)
    if (!here) return false
    let status = null
    try {
      const task = await this.cloud.fetchTask(id)
      status = task && task.status
    } catch (e) {
      console.log(`[daemon] Cancel for ${id.slice(0, 8)} not confirmed (${e.message}) — the next heartbeat decides`)
      return false
    }
    if (!ENDED_STATUSES.has(status)) {
      console.log(`[daemon] Cancel for ${id.slice(0, 8)} ignored — the platform says it is ${status}`)
      return false
    }
    const stopped = this.executor.killTask(id, `${status} on the platform`)
    if (stopped) {
      console.log(`[daemon] stopped task ${id.slice(0, 8)} — ${status} on the platform`)
    } else if (this.pendingTaskIds.has(id)) {
      // Still on its way to the executor (fetch/accept in flight): make sure it never starts.
      if (!this._cancelBeforeStart) this._cancelBeforeStart = new Set()
      this._cancelBeforeStart.add(id)
      console.log(`[daemon] task ${id.slice(0, 8)} is ${status} on the platform — it will not be started`)
      return true
    }
    return stopped
  }

  // ─── A2A Forwarding ──────────────────────────────────────────────
  async forwardToPeer (task) {
    const endpoint = task.config.peer_endpoint
    console.log(`[a2a] Forwarding result to peer: ${endpoint}`)

    const http = require('http')
    const https = require('https')
    const { URL } = require('url')
    const url = new URL(endpoint)
    const lib = url.protocol === 'https:' ? https : http

    // Read task output from the workspace
    const workspace = this.workspaces.get(task.id)
    let outputData = {}

    // Try to read output files from workspace
    if (workspace) {
      const files = this.workspaces.collectOutputFiles(task.id)
      outputData = { files }
    }

    const body = JSON.stringify({
      source_node: this.nodeName,
      source_task_id: task.id,
      label: task.config?.peer_label || `result-${task.type}`,
      data: {
        task_id: task.id,
        task_type: task.type,
        title: task.title,
        ...outputData
      }
    })

    return new Promise((resolve, reject) => {
      const req = lib.request(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': `IRIS-Node/${this.nodeName}`
        },
        rejectUnauthorized: false
      }, (res) => {
        let data = ''
        res.on('data', (chunk) => { data += chunk })
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            console.log(`[a2a] Peer accepted: ${data.substring(0, 100)}`)
            resolve()
          } else {
            console.error(`[a2a] Peer rejected: HTTP ${res.statusCode}`)
            resolve() // don't fail the task over A2A issues
          }
        })
      })

      req.on('error', (err) => {
        console.error(`[a2a] Peer unreachable: ${err.message}`)
        resolve() // non-fatal
      })

      req.setTimeout(10000, () => { req.destroy() })
      req.write(body)
      req.end()
    })
  }

  async checkPendingTasks () {
    try {
      const { tasks } = await this.cloud.getPendingTasks()
      if (tasks && tasks.length > 0) {
        console.log(`[daemon] Found ${tasks.length} pending task(s) — processing...`)
        for (const task of tasks) {
          await this.handleTaskDispatched({
            task_id: task.id,
            title: task.title
          })
        }
      }
    } catch (err) {
      console.log(`[daemon] Could not check pending tasks: ${err.message}`)
    }
  }

  // ─── CLI Auto-Bootstrap ──────────────────────────────────────────

  async _bootstrapCLI () {
    const irisCmd = path.join(os.homedir(), '.iris', 'bin', 'iris')

    if (fs.existsSync(irisCmd)) {
      try {
        const version = execSync(`"${irisCmd}" --version 2>/dev/null`, { encoding: 'utf-8', timeout: 5000 }).trim()
        console.log(`[daemon] IRIS CLI available: ${version || 'installed'}`)
      } catch {
        console.log('[daemon] IRIS CLI found at ~/.iris/bin/iris')
      }
      return
    }

    console.log('[daemon] IRIS CLI not found — bootstrapping...')

    try {
      // Download and run installer in silent mode (--only-code = just the binary). No credential:
      // the binary needs none, and the node key used to go here on the command line (#194722).
      execSync(cliBootstrapCommand(), {
        encoding: 'utf-8',
        timeout: 120000,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: cliBootstrapEnv(process.env)
      })

      if (fs.existsSync(irisCmd)) {
        console.log('[daemon] IRIS CLI installed at ~/.iris/bin/iris')
      } else {
        console.warn('[daemon] CLI install completed but binary not found — scripts using `iris` may fail')
      }
    } catch (err) {
      console.warn(`[daemon] CLI bootstrap failed (non-blocking): ${redact(err.message, [this.config.apiKey, process.env.NODE_API_KEY, process.env.IRIS_API_KEY])}`)
      console.warn('[daemon] Scripts using `iris` CLI will fail. Install manually: curl -fsSL https://heyiris.io/install-iris.sh | bash')
    }
  }

  /**
   * Check if the bridge daemon is outdated and notify the user.
   */
  async _checkBridgeUpdate () {
    try {
      const localVersion = require(path.join(__dirname, '..', 'package.json')).version
      const res = await fetch('https://api.github.com/repos/FREELABEL/iris-daemon/releases/latest', {
        headers: { Accept: 'application/json', 'User-Agent': 'iris-daemon' },
        signal: AbortSignal.timeout(10000),
      })
      if (!res.ok) return
      const data = await res.json()
      const remoteTag = (data.tag_name || '').replace(/^v/, '')
      if (!remoteTag || remoteTag === localVersion) {
        console.log(`[daemon] Bridge up to date: v${localVersion}`)
        return
      }
      const toNum = v => v.split('.').reduce((a, n, i) => a + Number(n) * Math.pow(1000, 2 - i), 0)
      if (toNum(remoteTag) > toNum(localVersion)) {
        console.warn(`[daemon] Bridge update available: v${localVersion} -> v${remoteTag}. Run: iris update`)
        try {
          execSync(`osascript -e 'display notification "Bridge v${remoteTag} available (current: v${localVersion}). Run: iris update" with title "IRIS Bridge Update"'`, { timeout: 5000, stdio: 'ignore' })
        } catch { /* non-macOS */ }
      }
    } catch { /* non-critical */ }
  }

  // ─── Local Schedule Registry ─────────────────────────────────────

  _startScheduleRegistry () {
    try {
      const { ScheduleRegistry } = require('./schedule-registry')
      this.scheduleRegistry = new ScheduleRegistry(this.config, this.cloud)
      this.scheduleRegistry.start()
    } catch (err) {
      console.warn('[schedules] Failed to start schedule registry:', err.message)
    }
  }

  // ─── Local Session Discovery ────────────────────────────────────
  // ── Mesh Networking ──────────────────────────────────────────────

  _startMesh () {
    const a2aPort = parseInt(process.env.A2A_PORT || '3200', 10)

    try {
      const MeshDiscovery = require('./mesh-discovery')
      const MeshRegistry = require('./mesh-registry')
      const MeshAuth = require('./mesh-auth')
      const MeshDispatch = require('./mesh-dispatch')
      const MeshChat = require('./mesh-chat')
      const MeshEnergy = require('./mesh-energy')

      this.meshAuth = new MeshAuth()
      this.meshRegistry = new MeshRegistry({ ownNodeName: this.nodeName })
      this.meshDiscovery = new MeshDiscovery({ nodeName: this.nodeName, port: a2aPort, nodeId: this.nodeId })
      this.meshDispatch = new MeshDispatch({ registry: this.meshRegistry, auth: this.meshAuth, ownNodeName: this.nodeName })
      this.meshChat = new MeshChat({ registry: this.meshRegistry, auth: this.meshAuth, ownNodeName: this.nodeName })
      this.meshEnergy = new MeshEnergy({ registry: this.meshRegistry, auth: this.meshAuth, resourceMonitor: this.resourceMonitor, ownNodeName: this.nodeName })

      // Wire discovery → registry
      this.meshDiscovery.on('peer-up', (peer) => {
        this.meshRegistry.addPeer(peer.name, peer.ip || peer.host, peer.port, 'mdns')
      })
      this.meshDiscovery.on('peer-down', (peer) => {
        this.meshRegistry.updatePeerStatus(peer.name, 'offline')
      })

      this.meshDiscovery.start()
      this.meshRegistry.startHealthChecks(15000)
      this.meshEnergy.start()

      console.log('[mesh] Mesh networking started')
    } catch (err) {
      console.warn('[mesh] Failed to start mesh networking:', err.message)
    }
  }

  _pushMeshResult (originNode, taskId, status, result, error) {
    if (!this.meshRegistry) return
    const peer = this.meshRegistry.getPeer(originNode)
    if (!peer || peer.status !== 'online') return

    const payload = JSON.stringify({
      type: 'mesh_task_result',
      task_id: taskId,
      status,
      result: result || null,
      error: error || null,
      from_node: this.nodeName,
      timestamp: new Date().toISOString()
    })

    const pfx = peer.prefix ?? ''
    const http = require('http')
    const req = http.request({
      host: peer.host,
      port: peer.port,
      path: `${pfx}/ingest`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      },
      timeout: 5000
    })
    req.on('error', () => { /* best effort */ })
    req.end(payload)
  }

  _stopMesh () {
    if (this.meshEnergy) this.meshEnergy.stop()
    if (this.meshRegistry) this.meshRegistry.stopHealthChecks()
    if (this.meshDiscovery) this.meshDiscovery.stop()
    console.log('[mesh] Mesh networking stopped')
  }

  /**
   * Register mesh HTTP routes on the Express app.
   * Called from startA2AServer() with the Express app and prefix.
   */
  _registerMeshRoutes (app, prefix) {
    if (!this.meshAuth || !this.meshRegistry) {
      // Visible, not silent. A bare `return` here turned a startup-ordering bug into a mesh
      // surface that never mounted and never said why (#182108) — the same failure family as
      // advertising on loopback and the A2A false-green. If this ever logs, mesh init has not
      // run before route registration.
      console.warn('[mesh] routes NOT registered — mesh not initialised before startA2AServer (ordering bug); mesh HTTP surface will be absent')
      return
    }

    // Two auth tiers (see mesh-auth.js). meshProtect = a paired peer's X-Mesh-Key; every peer
    // read/write passes it. operatorProtect = the local X-Bridge-Key; only the machine operator
    // may mint invites or mutate the registry. The mesh HTTP surface is exempt from the bridge's
    // global bridgeAuth (openPrefixes '/daemon/mesh/'), so EVERY route below must carry its own
    // gate — an ungated one is wide open the moment the listener binds routably (#182079).
    const meshProtect = this.meshAuth.middleware()
    const operatorProtect = this.meshAuth.operatorMiddleware()

    // ── Discovery & Registry ────────────────────────────────────
    // Read = paired peers (topology is not public). Mutation = operator only.

    app.get(`${prefix}/mesh/peers`, meshProtect, (req, res) => {
      res.json({ peers: this.meshRegistry.getAllPeers(), node: this.nodeName })
    })

    app.post(`${prefix}/mesh/peers`, operatorProtect, (req, res) => {
      const { host, port, psk } = req.body || {}
      if (!host) return res.status(400).json({ error: 'host required' })
      const peer = this.meshRegistry.addPeer(host, host, port || 3200, 'manual')
      if (psk) this.meshRegistry.setPeerKey(host, psk)
      res.json({ peer })
    })

    app.delete(`${prefix}/mesh/peers/:name`, operatorProtect, (req, res) => {
      this.meshRegistry.removePeer(req.params.name)
      res.json({ ok: true })
    })

    // ── Auth / Pairing ──────────────────────────────────────────
    // /invite is the credential factory — operator only (#182092). /pair is authenticated by the
    // invite CODE itself (a single-use, 5-min bearer secret the operator hands over out-of-band);
    // the joining peer holds neither the bridge token nor a PSK yet, so it cannot carry either.

    app.post(`${prefix}/mesh/invite`, operatorProtect, (req, res) => {
      const invite = this.meshAuth.generateInvite()
      res.json(invite)
    })

    app.post(`${prefix}/mesh/pair`, (req, res) => {
      const { code, node_name, host, port } = req.body || {}
      if (!code) return res.status(400).json({ error: 'code required' })
      try {
        const result = this.meshAuth.acceptInvite(code, node_name)
        // Register the peer with their PSK so the inviter can also initiate requests
        if (node_name) {
          const peerHost = host || req.ip || req.socket.remoteAddress
          const peerPort = port || 3200
          this.meshRegistry.addPeer(node_name, peerHost, peerPort, 'paired')
          this.meshRegistry.setPeerKey(node_name, result.psk)
        }
        res.json({ psk: result.psk, peer_name: this.nodeName })
      } catch (err) {
        res.status(400).json({ error: err.message })
      }
    })

    // ── Task Dispatch (protected) ───────────────────────────────

    app.post(`${prefix}/mesh/task`, meshProtect, async (req, res) => {
      const task = req.body
      if (!task || !task.type) return res.status(400).json({ error: 'task with type required' })

      const taskId = task.id || require('crypto').randomUUID()
      task.id = taskId

      this.meshDispatch.trackTask(taskId, 'accepted')
      res.json({ task_id: taskId, status: 'accepted' })

      // Execute asynchronously, then push result back to originator's /ingest
      task._source = 'mesh'
      try {
        const result = await this.executor.execute(task)
        this.meshDispatch.trackTask(taskId, 'completed', result)
        // Send result back to originator if we know them
        if (task.origin_node) {
          this._pushMeshResult(task.origin_node, taskId, 'completed', result)
        }
      } catch (err) {
        this.meshDispatch.trackTask(taskId, 'failed', null, err.message)
        if (task.origin_node) {
          this._pushMeshResult(task.origin_node, taskId, 'failed', null, err.message)
        }
      }
    })

    app.get(`${prefix}/mesh/task/:id/status`, meshProtect, (req, res) => {
      const status = this.meshDispatch.getTaskStatus(req.params.id)
      if (!status) return res.status(404).json({ error: 'Task not found' })
      res.json(status)
    })

    // ── Chat (protected) ────────────────────────────────────────

    app.post(`${prefix}/mesh/chat`, meshProtect, (req, res) => {
      const msg = req.body
      if (!msg || !msg.text) return res.status(400).json({ error: 'message with text required' })
      this.meshChat.receiveMessage(msg)
      res.json({ ok: true })
    })

    app.get(`${prefix}/mesh/chat`, meshProtect, (req, res) => {
      const { since, peer } = req.query
      res.json({ messages: this.meshChat.getMessages({ since, peer }), node: this.nodeName })
    })

    app.get(`${prefix}/mesh/chat/poll`, meshProtect, async (req, res) => {
      const msg = await this.meshChat.waitForMessage(30000)
      if (msg) {
        res.json({ message: msg })
      } else {
        res.status(204).end()
      }
    })

    // ── Energy Alerts ───────────────────────────────────────────
    // Both receive and read are paired-peer only — an energy telemetry read is still mesh state.

    app.post(`${prefix}/mesh/energy`, meshProtect, (req, res) => {
      this.meshEnergy.receiveAlert(req.body || {})
      res.json({ ok: true })
    })

    app.get(`${prefix}/mesh/energy`, meshProtect, (req, res) => {
      res.json({ alerts: this.meshEnergy.getAlerts() })
    })

    // Visibility for the operator: what the mesh surface is, and where it binds. When bound
    // routably this line is the one-glance confirmation that the surface is gated (#182079).
    const bindHost = require('./mesh-discovery').bridgeBindHost()
    console.log(`[mesh] routes registered on ${prefix}/mesh/* — invite+registry gated by X-Bridge-Key (operator), all peer ops+reads by X-Mesh-Key; bind=${bindHost}`)
  }

  // Returns the primary local (LAN) IP address of this machine.
  // This is sent with every heartbeat so the cloud dashboard can show
  // the real network address, not just the public IP seen by the hub.

  _getLocalIp () {
    try {
      const interfaces = os.networkInterfaces()
      for (const iface of Object.values(interfaces)) {
        for (const addr of iface) {
          if (addr.family === 'IPv4' && !addr.internal) {
            return addr.address
          }
        }
      }
    } catch { /* ignore */ }
    return null
  }

  // Fetches active CLI sessions from the bridge running on the same machine.
  // Returns a compact summary for inclusion in the heartbeat payload.

  _getLocalSessions () {
    try {
      const a2aPort = parseInt(process.env.A2A_PORT || '3200', 10)
      const http = require('http')

      // Synchronous-safe: we cache the last known sessions and update async
      // The heartbeat callback must be sync, so return cached data
      return this._cachedSessions || []
    } catch {
      return []
    }
  }

  // Capabilities this node can serve, derived from the browser-session files it holds.
  // The cloud maps these onto ComputeNode.capabilities so the dispatcher routes
  // session-bound tasks (e.g. YouTube discover) ONLY to a node that can actually run
  // them. Sync (fs) — safe in the heartbeat callback. Reports the FULL current set so
  // a deleted/expired session clears the capability on the next heartbeat.
  _getSessionCapabilities () {
    try {
      const fs = require('fs'); const path = require('path'); const os = require('os')
      const somDir = path.join(os.homedir(), '.iris', 'bridge', 'som')
      const caps = {}
      if (fs.existsSync(path.join(somDir, 'youtube-auth.json'))) caps.youtube = true
      let files = []
      try { files = fs.readdirSync(somDir) } catch { files = [] }
      if (files.some(f => f.startsWith('instagram-auth-'))) caps.instagram = true
      if (files.some(f => f.startsWith('linkedin-auth'))) caps.linkedin = true
      if (files.some(f => f.startsWith('twitter-auth') || f.startsWith('x-auth'))) caps.twitter = true
      return caps
    } catch {
      return {}
    }
  }

  /**
   * Scan the live sessions' worktrees for touched files (#193188), in the background: the
   * heartbeat state callback is synchronous, so it reads the last finished scan. One at a time.
   */
  _refreshWorkFiles (sessions) {
    if (this._workFilesScanning) return
    this._workFilesScanning = true
    require('./work-files').collectWorkFiles(sessions)
      .then((r) => { this._workFilesReport = r })
      .catch(() => {})
      .finally(() => { this._workFilesScanning = false })
  }

  // Called periodically to refresh the session cache (async-safe)
  /**
   * Refresh the AI-session cache reported to the fleet on every heartbeat.
   *
   * This used to GET /api/discover and then parse the response as though it were
   * { claude_code: [...], opencode: [...], ollama: [...] }. It is not — that is
   * the Discover/social endpoint and returns nothing of that shape — so the loop
   * below always found zero providers and `active_sessions` shipped as [] on
   * every heartbeat since it was written. The server only persists the field
   * when it is non-empty, so `sessions_updated_at` was never set either, and the
   * fleet had no idea what was running on any machine.
   *
   * Two bugs, not one: even pointed at the right path it would have failed,
   * because the session endpoints require X-Bridge-Key and no header was sent.
   * A 401 parsed as JSON yields {error: ...}, which has no provider keys, which
   * produces an empty array — the same silent zero. Nothing anywhere said
   * "unauthorized".
   *
   * Now: one call per provider against the endpoints that actually serve this,
   * with counts=0. message_count is the only field requiring a full transcript
   * read (870 MB across 164 files on a working machine), and a fleet inventory
   * does not need it — see iris-daemon 49130dd.
   */
  async _refreshSessionCache () {
    // Why a provider could not be asked, per provider — so a refresh that reaches nothing says why
    // on the heartbeat instead of only in a log nobody reads (#195015).
    const failures = []
    const target = require('./session-status').bridgeTarget()
    try {
      const http = require('http')
      let token = null
      try { token = require('../lib/bridge-auth').getToken() } catch { token = null }

      const getJson = (path) => new Promise((resolve) => {
        const fail = (why) => { failures.push({ path, why }); resolve(null) }
        const req = http.get({
          host: target.host,
          port: target.port,
          path,
          headers: token ? { 'X-Bridge-Key': token, Accept: 'application/json' } : { Accept: 'application/json' }
        }, (res) => {
          let body = ''
          res.on('data', chunk => { body += chunk })
          res.on('end', () => {
            // Report the status rather than swallowing it — a 401 and an empty
            // fleet look identical from the outside, which is how this stayed
            // broken.
            if (res.statusCode !== 200) {
              console.log(`[sessions] ${path} -> HTTP ${res.statusCode}`)
              fail(`HTTP ${res.statusCode}`)
              return
            }
            try { resolve(JSON.parse(body)) } catch { fail('not JSON') }
          })
        })
        req.on('error', (e) => fail(e && e.code ? e.code : 'connection error'))
        req.setTimeout(5000, () => { req.destroy(); fail('timed out after 5 s') })
      })

      // Which session sources to ask comes from registry/coding-agents.yaml (#194315), not from a
      // list kept here: a new agent's collector is a block in that file plus a bridge route. The
      // slugs on the wire (claude-code) differ from the names reported upward (claude_code, the
      // task_type vocabulary); the registry carries both. Until #194315 this was a hard-coded
      // [claude-code, opencode, ollama, codex (#188539, list-only), acp (#191170)] — the registry
      // test pins that set, so moving to the file changed nothing that is asked.
      const codingAgents = require('../lib/coding-agents')
      const providers = codingAgents.collectors()

      const sessions = []
      const truncated = []
      const unreachable = []
      // IRIS / OpenCode servers the opencode route identified (#195015), for the open hint.
      let engines = []
      // Running agents, read while the routes are asked: which sessions are live, and the agents no
      // collector lists (#195015). null = the process list could not be read, never "none running".
      const procsPromise = require('../lib/agent-processes').scanAgentProcesses()
      for (const { slug, name } of providers) {
        // opencode can say which sessions are WORKING (step 4b); claude-code has no such endpoint.
        const live = slug === 'opencode' ? '&live=1' : ''
        const data = await getJson(`/api/sessions/${slug}?limit=${SESSIONS_PER_PROVIDER_LIMIT}&counts=0${live}`)

        // null means we could NOT ASK — a non-200, a parse failure, a timeout. It does not
        // mean the provider has no sessions, and `(data && data.sessions) || []` silently
        // turned the first into the second. That is the same collapse fixed one layer up in
        // #183538, still present here: a node whose bridge cannot serve /api/sessions/* was
        // reporting a confident "zero sessions" instead of "I could not look".
        if (data === null) {
          unreachable.push(name)
          continue
        }

        const rows = data.sessions || []
        if (Array.isArray(data.engines)) engines = engines.concat(data.engines)

        // Truncation must be VISIBLE. The old limit of 10 per provider produced exactly 20
        // sessions on every node — measured identically on two different machines with
        // different workloads, which is what a silent cap looks like from outside. A list
        // quietly cut cannot be told from a list that is complete.
        if (rows.length >= SESSIONS_PER_PROVIDER_LIMIT) truncated.push(name)

        for (const s of rows) {
          sessions.push({
            session_id: s.session_id,
            provider: s.provider || name,
            // The registry's id for the agent behind this row (claude_code, codex, gemini_cli…), so
            // every surface groups and labels sessions the same way. An ACP row resolves to the agent
            // it drives; a name nobody registered stays visible as itself with agent null.
            ...(() => { const a = codingAgents.agentOf(s.provider || name, s.agent); return { agent: a.id, agent_name: a.name } })(),
            name: s.name || 'Session',
            // A name a human can use. `name` stays raw; this is derived, so nothing is lost.
            // Measured live: 14 sessions across two machines had names that were not
            // identifiers at all — a box-drawing rule, Nerd Font private-use glyphs, a raw
            // tool-use id, and 'New session - <iso>'. Derived HERE so the MCP tools and the
            // API fleet view get it too, not just one renderer.
            label: sessionLabel(s),
            // DERIVED from updated_at, never defaulted to 'active'.
            //
            // This was `s.status || 'active'`, so every session whose provider gave no
            // status — all of them, for opencode — was stamped active. Measured on the live
            // fleet: 40 sessions, ONE distinct status value, oldest 15 days old and still
            // reported as running. Absence was being recorded as activity.
            // ...and overridden by a MEASURED activity when opencode reports the session working
            // (step 4b): `status` + `activity` (working | retrying | null = not measured).
            ...sessionActivity(s),
            // The question a person is being waited on for, when there is one (#188536). Carried even
            // when status is not needs_you (an old, probably-abandoned prompt) so nothing is hidden.
            waiting: s.waiting || null,
            project_path: s.project_path || null,
            // First ask / last ask / last reply, short (#194315, lib/session-digest.js). null when the
            // provider has none, the session is older than 48 h, or IRIS_SESSION_DIGESTS=off.
            digest: s.digest || null,
            git_branch: s.git_branch || null,
            model: s.model || null,
            updated_at: s.updated_at || null,
            // Read by annotateSessions below, which puts the tool fields on (#195015).
            tool: s.tool || null,
            tool_version: s.tool_version || null,
            created_at: s.created_at || null,
            server: s.server || null
          })
        }
      }

      // One label per tool on every row — IRIS and OpenCode told apart per session — plus running
      // state, and the running agents no collector listed (#195015, lib/agent-sessions.js).
      {
        const agentSessions = require('../lib/agent-sessions')
        const procs = await procsPromise
        const annotated = agentSessions.annotateSessions({
          rows: sessions.splice(0),
          procs,
          claudeLive: agentSessions.readClaudeLive(fs),
          engines: [...engines, ...agentSessions.identifyEngines({ procs })],
          agentOf: (p, a) => codingAgents.agentOf(p, a)
        })
        for (const r of annotated) {
          // The fleet's agent fields follow the tool, so IRIS rows are no longer labelled opencode.
          const a = codingAgents.agentOf(r.tool)
          if (a.id) { r.agent = a.id; r.agent_name = a.name }
          if (!r.label) r.label = sessionLabel(r)
          if (!r.status) Object.assign(r, sessionActivity(r))
          // Kept small: started_at carries created_at; the server URL rides only inside `open`.
          delete r.server
          delete r.process_only
          delete r.created_at
          if (r.waiting === undefined) r.waiting = null
          sessions.push(r)
        }
      }

      // A provider that timed out this cycle keeps its last known rows rather than vanishing from
      // the fleet until the next good cycle (#190956). Still named in `unreachable` below.
      sessions.push(...require('./session-status').carryUnreachable(this._cachedSessions, unreachable))

      // Freshest first, so anything that truncates downstream keeps live work rather than
      // whichever fossils happened to sort first.
      sessions.sort((a, b) => Date.parse(b.updated_at || 0) - Date.parse(a.updated_at || 0))

      this._cachedSessionsTruncated = truncated
      this._cachedSessionsUnreachable = unreachable

      // Reportable only if we could ask AT LEAST ONE provider. If every provider was
      // unreachable we know nothing, and saying "zero sessions" would be a confident lie —
      // the heartbeat omits the field instead and the server keeps the last known list
      // without re-timestamping it.
      //
      // A PARTIAL failure still reports, because what we did learn is true and useful; the
      // providers we could not reach are named so the gap is visible rather than implied by
      // an absence.
      this._sessionsReportable = unreachable.length < providers.length
      this._sessionsUnreportedReason = this._sessionsReportable ? null : require('./session-status').unreportedReason(failures, target)
      if (unreachable.length) {
        console.warn(`[sessions] could not reach: ${unreachable.join(', ')} — their sessions are UNKNOWN, not zero`)
      }
      if (truncated.length) {
        console.log(`[sessions] hit the ${SESSIONS_PER_PROVIDER_LIMIT}-session cap for: ${truncated.join(', ')} — the fleet view is incomplete for those providers`)
      }

      this._cachedSessions = sessions
      this._refreshWorkFiles(sessions)
    } catch (err) {
      // Could NOT look. Keep whatever was last known, but stop claiming it is current —
      // the heartbeat will omit the field entirely, so the server preserves the old list
      // without re-timestamping it as freshly confirmed.
      this._sessionsReportable = false
      this._sessionsUnreportedReason = `the session refresh failed: ${(err && err.message) || 'unknown error'}`
      console.warn(`[sessions] refresh failed, not reporting this cycle: ${err && err.message}`)
    }
  }

  _dirSize (dir) {
    let total = 0
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true })
      for (const e of entries) {
        const p = path.join(dir, e.name)
        if (e.isFile()) total += fs.statSync(p).size
        else if (e.isDirectory() && e.name !== 'node_modules' && e.name !== '.git') {
          total += this._dirSize(p)
        }
      }
    } catch { /* permission errors */ }
    return total
  }

  async shutdown (signal) {
    // Guard re-entry, NOT "not running yet" (#188006). A daemon still retrying cloud auth has
    // running=false; returning here left it alive with its socket already removed — an
    // invisible second daemon that heartbeated as soon as its retry succeeded.
    if (this._shuttingDown) return
    this._shuttingDown = true
    this.running = false
    // Whatever below hangs, this process exits. A daemon that has given up its socket must
    // not outlive it.
    const hardExit = setTimeout(() => process.exit(0), 10000)
    if (hardExit.unref) hardExit.unref()

    console.log(`\n[daemon] Shutting down (${signal})...`)

    if (this.autoUpdate) this.autoUpdate.stop()
    if (this.localModels) this.localModels.stop()
    if (this._inferenceTimer) clearInterval(this._inferenceTimer)
    if (this.inference) this.inference.stop()
    if (this._phoneTimer) clearInterval(this._phoneTimer)
    if (this._browserSessionTimer) clearInterval(this._browserSessionTimer)
    if (this._accessTimer) clearInterval(this._accessTimer)
    if (this.phone) this.phone.stop()
    if (this.meshLlm) this.meshLlm.stop()

    // Stop mesh networking
    this._stopMesh()

    // Stop resource monitor
    if (this.resourceMonitor) this.resourceMonitor.stop()

    // Stop heartbeat
    if (this.heartbeat) this.heartbeat.stop()

    // Disconnect Pusher
    if (this.sessionStreamer) this.sessionStreamer.stopAll()
    if (this.pusher) this.pusher.disconnect()

    // Stop A2A server
    if (this.a2aServer) {
      this.a2aServer.close()
      console.log('[a2a] HTTP server stopped')
    }

    // Kill running tasks (also cleans up tmux sessions) — and SAY so (#191560). The process used to
    // log "Killing task" and exit; the platform kept the task "pending 1%" for 20+ minutes.
    const interrupted = [...new Set([
      ...this.executor.runningTasks.keys(),
      ...(this.inflight ? this.inflight.list() : []),
    ])]
    const why = `the IRIS daemon on ${this.nodeName} was stopped (${signal}) while this task ran; it did not finish`
    this.executor.killAll(why)
    if (interrupted.length) {
      const done = await reportInterrupted(this.cloud, interrupted, why, 3000)
      if (this.inflight) for (const id of done) this.inflight.remove(id)
      console.log(`[daemon] Reported ${done.length}/${interrupted.length} interrupted task(s) to the platform`)
    }

    // Stop tmux zombie cleanup interval
    if (this._tmuxCleanupInterval) clearInterval(this._tmuxCleanupInterval)
    if (this._vaultAuto) { this._vaultAuto.stop(); this._vaultAuto = null }

    // Write stopped status with PID for diagnostics
    try {
      const statusPath = STATUS_FILE
      const dir = path.dirname(statusPath)
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(statusPath, JSON.stringify({
        status: 'stopped',
        pid: process.pid,
        node_id: this.nodeId,
        node_name: this.nodeName,
        stopped_at: new Date().toISOString(),
        signal,
      }, null, 2))
    } catch { /* non-critical */ }

    // Mark node offline
    try {
      await Promise.race([
        this.cloud.markOffline(),
        new Promise((resolve, reject) => setTimeout(() => reject(new Error('timeout')), 3000))
      ])
      console.log('[daemon] Marked offline')
    } catch { /* best effort */ }

    console.log('[daemon] Goodbye.')
    process.exit(0)
  }
}

module.exports = { Daemon }
