/**
 * Manages the lifecycle of a local `moli serve` child process daemon.
 *
 * Automatically allocates a free port, launches `moli serve`, awaits protocol readiness,
 * and cleanly disposes of the process on plugin unload or failure.
 *
 * @module dsh-web-fetch-moli/moli-process
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { createServer } from 'node:net'

/** Get an ephemeral free port from the OS network stack. */
export async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr !== null ? addr.port : 9222
      srv.close(err => {
        if (err) reject(err)
        else resolve(port)
      })
    })
    srv.on('error', reject)
  })
}

/** Check whether a CDP server responds on `/json/version`. */
export async function checkCdpEndpointHealthy(endpoint: string, timeoutMs = 1000): Promise<boolean> {
  try {
    const url = new URL('/json/version', endpoint.startsWith('http') ? endpoint : `http://${endpoint}`)
    const res = await fetch(url.toString(), { signal: AbortSignal.timeout(timeoutMs) })
    return res.ok
  } catch {
    return false
  }
}

/**
 * How long a verified live local daemon skips re-probing `/json/version` on
 * subsequent `ensure()` calls. Process crashes clear `child`/`endpoint`
 * immediately via the `exit`/`error` listeners, and the CDP connection pool
 * maintains its own WebSocket liveness heartbeat.
 */
const HEALTH_CHECK_TTL_MS = 10_000

/**
 * Manages the local Moli CDP daemon process (`moli serve`).
 */
export class MoliProcessManager {
  private child: ChildProcess | undefined
  private endpoint: string | undefined
  private binaryPath: string | undefined
  private lastHealthyAt = 0
  private healthCheck: { child: ChildProcess; promise: Promise<boolean> } | undefined
  private starting: Promise<string> | undefined
  private startingBinaryPath: string | undefined
  private startGeneration = 0
  private stderrBuffer: string[] = []
  private disposed = false

  /** Get the current live endpoint if running. */
  get currentEndpoint(): string | undefined {
    return this.endpoint
  }

  /** Get the executable path the current live daemon was spawned with. */
  get currentBinaryPath(): string | undefined {
    return this.binaryPath
  }

  /**
   * Ensure a local Moli serve daemon is running and healthy.
   *
   * @param moliPath - executable binary path.
   * @returns CDP endpoint URL (e.g. `http://127.0.0.1:9222`).
   * @throws after {@link stop} was called — a disposed manager must never
   *   spawn a new daemon nothing will own afterwards (orphan leak).
   */
  async ensure(moliPath: string, _maxConcurrency?: number): Promise<string> {
    if (this.disposed) {
      throw new Error('moli process manager is disposed; cannot start a new daemon')
    }

    if (this.child && this.endpoint) {
      const currentChild = this.child
      const currentEndpoint = this.endpoint
      // If the configured executable changed (e.g. hot-reloaded `moliPath`),
      // recycle the daemon instead of reusing the previous binary.
      if (this.binaryPath !== undefined && this.binaryPath !== moliPath) {
        await this.stop()
        if (this.disposed) {
          throw new Error('moli process manager is disposed; cannot start a new daemon')
        }
      } else {
        const alive = currentChild.exitCode === null && currentChild.signalCode === null
        if (alive && Date.now() - this.lastHealthyAt < HEALTH_CHECK_TTL_MS) {
          return currentEndpoint
        }
        let isLive = false
        if (alive) {
          // Deduplicate concurrent health probes for the same daemon after TTL expiry.
          if (this.healthCheck?.child !== currentChild) {
            const probe = this.checkEndpointHealthy(currentEndpoint, 500).finally(() => {
              if (this.healthCheck?.promise === probe) this.healthCheck = undefined
            })
            this.healthCheck = { child: currentChild, promise: probe }
          }
          isLive = await this.healthCheck.promise
        }
        if (this.disposed) {
          throw new Error('moli process manager is disposed; cannot start a new daemon')
        }
        if (isLive && this.child === currentChild && this.endpoint === currentEndpoint) {
          this.lastHealthyAt = Date.now()
          return currentEndpoint
        }
        // Stale or dead process. Stop only if this exact child is still registered;
        // a concurrent caller or explicit stop() may already have swapped in a
        // replacement daemon, which a late probe must never kill.
        if (this.child === currentChild) {
          await this.stop()
          // A concurrent dispose may have raced the recoverable stop.
          if (this.disposed) {
            throw new Error('moli process manager is disposed; cannot start a new daemon')
          }
        }
        // If a concurrent caller already finished bringing up a fresh replacement
        // while we were probing or stopping the stale daemon, reuse it immediately.
        if (
          this.child
          && this.child !== currentChild
          && this.endpoint
          && (this.binaryPath === undefined || this.binaryPath === moliPath)
          && this.child.exitCode === null
          && this.child.signalCode === null
        ) {
          return this.endpoint
        }
      }
    }

    if (this.starting && this.startingBinaryPath === moliPath) return this.starting
    if (this.starting) {
      await this.stop()
      if (this.disposed) {
        throw new Error('moli process manager is disposed; cannot start a new daemon')
      }
    }

    const generation = ++this.startGeneration
    const startAttempt = (async () => {
      try {
        const port = await getFreePort()
        if (this.disposed) {
          throw new Error('moli process manager is disposed; cannot start a new daemon')
        }
        if (this.startGeneration !== generation) {
          throw new Error('moli serve start was superseded by a stop() or a replacement; retry ensure() to join the live daemon')
        }
        const endpoint = `http://127.0.0.1:${port}`
        this.stderrBuffer = []

        // Keep --layout for on-demand SPA scroll geometry, but omit --resource
        // (optional images/fonts/media are unnecessary for HTML->Markdown fetch)
        // and omit --http-max-concurrent / --http-max-host-connections so Moli
        // keeps its native 256 / 32 subresource pool instead of throttling to
        // page-level maxConcurrency.
        const args = ['serve', '--host', '127.0.0.1', '--port', String(port), '--layout']

        const child = this.spawnDaemon(moliPath, args)
        this.child = child
        this.binaryPath = moliPath

        // Drain stdout: a piped-but-unread stdout fills the OS pipe buffer
        // (~64KB) and the daemon wedges inside a write() call — the exact
        // "healthy socket, unresponsive engine" failure this guards against.
        child.stdout?.on('data', () => {})

        child.stderr?.on('data', (chunk: Buffer) => {
          this.stderrBuffer.push(chunk.toString('utf-8'))
          if (this.stderrBuffer.length > 50) this.stderrBuffer.shift()
        })

        child.on('error', () => {
          // Ownership check: this child may have been replaced already (a
          // stop() that timed out, then a fresh ensure()); a stale child's
          // late error must not deregister its replacement.
          if (this.child === child) {
            this.child = undefined
            this.endpoint = undefined
            this.binaryPath = undefined
            this.lastHealthyAt = 0
            if (this.healthCheck?.child === child) this.healthCheck = undefined
          }
        })

        child.on('exit', () => {
          if (this.child === child) {
            this.child = undefined
            this.endpoint = undefined
            this.binaryPath = undefined
            this.lastHealthyAt = 0
            if (this.healthCheck?.child === child) this.healthCheck = undefined
          }
        })

        // A dispose that raced us between getFreePort() and spawn() must not
        // leave this fresh daemon unowned: kill it here and fail the caller.
        if (this.disposed) {
          this.killTree(child)
          throw new Error('moli process manager is disposed; cannot start a new daemon')
        }

        // Poll /json/version until ready or timeout
        const deadline = Date.now() + 5000
        let ready = false
        while (Date.now() < deadline) {
          // A concurrent stop()/dispose() kills the daemon mid-start; fail
          // with the disposed reason instead of a confusing "not ready".
          if (this.disposed) {
            throw new Error('moli process manager is disposed; cannot start a new daemon')
          }
          if (child.exitCode !== null || child.signalCode !== null) {
            const code = child.exitCode ?? child.signalCode
            const errOutput = this.stderrBuffer.join('')
            throw new Error(`moli serve exited prematurely with code ${code}: ${errOutput}`)
          }
          if (await this.checkEndpointHealthy(endpoint, 200)) {
            ready = true
            break
          }
          await new Promise(r => setTimeout(r, 50))
        }

        if (!ready) {
          // Ownership check: if a replacement ensure() took over this.child,
          // calling stop() would kill the replacement daemon instead of this one.
          if (this.child === child) {
            await this.stop()
          } else {
            this.killTree(child)
          }
          const errOutput = this.stderrBuffer.join('')
          throw new Error(`moli serve failed to become ready within 5s at ${endpoint}: ${errOutput}`)
        }

        if (this.child !== child) {
          // Ownership check: a stop() or replacement ensure() took over while
          // this attempt was in flight, so this daemon was never registered —
          // no later stop() would ever kill it. Kill it here and fail the
          // caller; a retry joins the live replacement through dedup instead
          // of leaving an orphan daemon next to it.
          this.killTree(child)
          throw new Error('moli serve start was superseded by a stop() or a replacement; retry ensure() to join the live daemon')
        }
        this.endpoint = endpoint
        this.lastHealthyAt = Date.now()
        return endpoint
      } finally {
        // Ownership check for the dedup slot: stop() clears `starting` while
        // this attempt is still winding down, and a later ensure() may have
        // registered its own attempt since — only the latest attempt may
        // clear the slot, or that ensure()'s dedup would be lost and a third
        // daemon could be spawned alongside a live one.
        if (this.startGeneration === generation) {
          this.starting = undefined
          this.startingBinaryPath = undefined
        }
      }
    })()

    this.startingBinaryPath = moliPath
    this.starting = startAttempt
    return startAttempt
  }

  /**
   * Stop the current local Moli daemon while keeping this manager reusable.
   * A later {@link ensure} may start a replacement (for crash recovery).
   */
  async stop(): Promise<void> {
    const child = this.child
    this.child = undefined
    this.endpoint = undefined
    this.binaryPath = undefined
    this.lastHealthyAt = 0
    this.healthCheck = undefined
    this.starting = undefined
    this.startingBinaryPath = undefined

    if (!child) return

    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM')
        const killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL')
          }
        }, 1500)
        await new Promise<void>((resolve) => {
          const exitTimer = setTimeout(resolve, 5_000)
          child.once('exit', () => {
            clearTimeout(killTimer)
            clearTimeout(exitTimer)
            resolve()
          })
        })
      }
    } catch {
      // Best-effort
    }
  }

  /**
   * Permanently dispose this manager. Unlike {@link stop}, later ensure calls
   * fail fast so an in-flight plugin teardown cannot resurrect an orphan.
   */
  async dispose(): Promise<void> {
    this.disposed = true
    await this.stop()
  }

  /**
   * Probe CDP endpoint readiness. Protected seam so tests can script health
   * transitions deterministically without mocking global fetch.
   */
  protected checkEndpointHealthy(endpoint: string, timeoutMs: number): Promise<boolean> {
    return checkCdpEndpointHealthy(endpoint, timeoutMs)
  }

  /**
   * Spawn the daemon child process. Protected seam: tests substitute a fake
   * executable on platforms where script-file fakes cannot be spawned
   * (Node's Windows security patch rejects .cmd/.bat without `shell: true`).
   */
  protected spawnDaemon(moliPath: string, args: string[]): ChildProcess {
    return spawn(moliPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
    })
  }

  /** Fire-and-forget kill used when a raced spawn must be cleaned up. */
  private killTree(child: ChildProcess): void {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM')
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        }, 1500)
      }
    } catch {
      // Best-effort
    }
  }
}
