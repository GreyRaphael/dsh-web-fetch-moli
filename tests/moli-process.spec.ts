import { afterAll, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { checkCdpEndpointHealthy, getFreePort, MoliProcessManager } from '../src/moli-process.ts'
import { resolveMoliBinary } from '../src/moli-resolve.ts'

/**
 * A stay-alive daemon double that never serves CDP, so `ensure`'s readiness
 * poll keeps looping — the state the lifecycle races must interrupt. Its
 * SIGTERM trap turns `stop()`'s kill into a clean exit the poll can observe
 * via `exitCode !== null` (a signal-killed child leaves `exitCode` null).
 * Writes to stderr so the test can deterministically wait until the trap is ready.
 */
const FAKE_DAEMON_CODE = 'process.on("SIGTERM", () => process.exit(0)); process.stderr.write("READY\\n"); setInterval(() => {}, 1000)'

/** The lingering variant: exits cleanly 400ms after its SIGTERM. */
const LINGERING_DAEMON_CODE = 'process.on("SIGTERM", () => setTimeout(() => process.exit(0), 400)); process.stderr.write("READY\\n"); setInterval(() => {}, 1000)'

/** SIGKILL the survivors of `children` and resolve once every child is reaped. */
async function reap(children: ChildProcess[]): Promise<void> {
  for (const child of children) {
    if (child.exitCode === null) child.kill('SIGKILL')
  }
  await Promise.all(children.map(child => new Promise<void>(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve()
    child.once('exit', () => resolve())
  })))
}

describe('moli-process', () => {
  it('getFreePort returns an ephemeral port > 1024', async () => {
    const port = await getFreePort()
    expect(port).toBeGreaterThan(1024)
    expect(port).toBeLessThan(65536)
  })

  it('checkCdpEndpointHealthy returns false for dead endpoint', async () => {
    const port = await getFreePort()
    const healthy = await checkCdpEndpointHealthy(`http://127.0.0.1:${port}`, 200)
    expect(healthy).toBe(false)
  })
})

describe('MoliProcessManager disposal and cleanup', () => {
  afterAll(() => {
    vi.restoreAllMocks()
  })

  /**
   * A manager whose daemon is a real stay-alive node child (spawned from the
   * platform's own node binary — a real executable, never a .cmd/.bat script,
   * which Node's Windows security patch rejects without `shell: true` with
   * EINVAL). The child never serves CDP, so `ensure`'s readiness poll keeps
   * looping — exactly the state the dispose race must interrupt.
   */
  class FakeDaemonManager extends MoliProcessManager {
    children: ChildProcess[] = []
    spawnedArgs: string[][] = []

    /** The stay-alive script for the child about to be spawned. */
    protected daemonCode(_index: number): string {
      return FAKE_DAEMON_CODE
    }

    protected spawnDaemon(_moliPath: string, args: string[]): ChildProcess {
      this.spawnedArgs.push([...args])
      const child = spawn(process.execPath, ['-e', this.daemonCode(this.children.length)], {
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      child.stderr?.once('data', () => {
        ;(child as unknown as { _ready?: boolean })._ready = true
      })
      this.children.push(child)
      return child
    }

    /** The manager's live child reference (the private field under test). */
    get childRef(): ChildProcess | undefined {
      return (this as unknown as { child?: ChildProcess }).child
    }

    /** The manager's in-flight start attempt (the private field under test). */
    get startingRef(): Promise<string> | undefined {
      return (this as unknown as { starting?: Promise<string> }).starting
    }

    async killAll(): Promise<void> {
      await reap(this.children)
    }
  }

  /**
   * A manager whose FIRST daemon lingers: it traps SIGTERM and exits 1.2s
   * later — long enough for a replacement `ensure()` to take over the child
   * reference, so the first child's `exit` event lands while a newer child is
   * already registered (the stale-exit race).
   */
  class LingeringFirstDaemonManager extends FakeDaemonManager {
    protected override daemonCode(index: number): string {
      return index === 0 ? LINGERING_DAEMON_CODE : FAKE_DAEMON_CODE
    }
  }

  /** Poll until the manager has spawned `count` fake daemons. */
  async function waitForChildren(manager: FakeDaemonManager, count: number): Promise<void> {
    for (let i = 0; i < 200 && manager.children.length < count; i += 1) {
      await new Promise(resolve => { setTimeout(resolve, 20) })
    }
    expect(manager.children.length).toBeGreaterThanOrEqual(count)
  }

  /** Wait until the fake daemon has booted and emitted its readiness byte. */
  async function waitForDaemonReady(child: ChildProcess | undefined): Promise<void> {
    if (!child) return
    if ((child as unknown as { _ready?: boolean })._ready) return
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>((resolve) => {
      let resolved = false
      const done = () => {
        if (!resolved) {
          resolved = true
          clearTimeout(timer)
          resolve()
        }
      }
      const timer = setTimeout(done, 2000)
      child.stderr?.once('data', done)
      child.once('exit', done)
    })
  }

  it('stop() keeps the manager reusable while dispose() permanently rejects ensure()', async () => {
    const manager = new MoliProcessManager()
    await manager.stop()
    // A recoverable stop must not trip the orphan guard. This invalid binary
    // may fail to spawn, but specifically must not fail as disposed.
    const afterStop = await manager.ensure('/definitely/missing/moli', 1).catch(error => error)
    expect(afterStop).toBeInstanceOf(Error)
    expect((afterStop as Error).message).not.toContain('disposed')

    await manager.dispose()
    await expect(manager.ensure('/usr/bin/env', 1)).rejects.toThrow('disposed')
  })

  it('ensure() fails with the disposed reason when dispose() races a start', { timeout: 15_000 }, async () => {
    const manager = new FakeDaemonManager()
    try {
      // A dispose racing a start: the fake daemon stays alive (never ready),
      // so the start loop is still polling when stop() flips the flag.
      // Attach the rejection handler immediately: dispose waits for child
      // shutdown while the start loop may reject in parallel.
      const startPromise = manager.ensure('/fake/moli', 1).then(
        () => { throw new Error('expected start to reject') },
        (error: unknown) => error,
      )
      // Let the start path advance past spawn into its readiness poll.
      await new Promise(resolve => { setTimeout(resolve, 150) })
      await manager.dispose()
      const startError = await startPromise
      expect(startError).toBeInstanceOf(Error)
      expect((startError as Error).message).toContain('disposed')

      // Nothing left registered after the raced start failed.
      await new Promise(resolve => { setTimeout(resolve, 100) })
      expect(manager.currentEndpoint).toBeUndefined()
    } finally {
      await manager.killAll()
    }
  })

  it('a superseded start attempt must not clear the replacement attempt\'s dedup slot', { timeout: 15_000 }, async () => {
    const manager = new FakeDaemonManager()
    const pending: Array<Promise<unknown>> = []
    try {
      const first = manager.ensure('/fake/moli', 1).catch((error: unknown) => error)
      pending.push(first)
      await waitForChildren(manager, 1)
      await waitForDaemonReady(manager.children[0])

      // stop() kills the daemon and clears the dedup slot while the first
      // attempt is still winding down; the replacement registers its own
      // attempt in the same tick.
      const stopping = manager.stop()
      pending.push(manager.ensure('/fake/moli', 1).catch((error: unknown) => error))
      expect(manager.startingRef).toBeDefined()

      await stopping
      const firstError = await first
      expect(firstError).toBeInstanceOf(Error)
      // The superseded attempt failed via its fast path (the daemon's clean
      // exit), so only its `finally` — the code under test — can touch the
      // replacement's dedup slot.
      expect((firstError as Error).message).toContain('exited prematurely')
      expect(manager.startingRef).toBeDefined()

      // Dedup still holds: a further ensure() joins the replacement attempt
      // instead of spawning a third daemon next to the live one.
      pending.push(manager.ensure('/fake/moli', 1).catch((error: unknown) => error))
      await new Promise(resolve => { setTimeout(resolve, 300) })
      expect(manager.children.length).toBe(2)
    } finally {
      await manager.stop()
      await Promise.allSettled(pending)
      await reap(manager.children)
    }
  })

  it('a stale daemon\'s late exit must not clear the replacement\'s child reference', { timeout: 15_000 }, async () => {
    const manager = new LingeringFirstDaemonManager()
    const pending: Array<Promise<unknown>> = []
    try {
      pending.push(manager.ensure('/fake/moli', 1).catch((error: unknown) => error))
      await waitForChildren(manager, 1)
      await waitForDaemonReady(manager.children[0])

      // stop() lingers on the first child's delayed exit; the replacement
      // ensure() takes over the child reference long before that exit lands.
      const stopping = manager.stop()
      pending.push(manager.ensure('/fake/moli', 1).catch((error: unknown) => error))
      await waitForChildren(manager, 2)
      expect(manager.childRef).toBe(manager.children[1])

      // The first child has now exited — its stale handler must not
      // deregister the live replacement.
      await stopping
      const firstChild = manager.children[0]
      if (process.platform === 'win32') {
        // Windows does not support POSIX signals; Node emulates SIGTERM by
        // forcefully terminating the process via TerminateProcess, which reports
        // exitCode: null and signalCode: 'SIGTERM'.
        expect(firstChild?.signalCode).toBe('SIGTERM')
      } else {
        expect(firstChild?.exitCode).toBe(0)
      }
      expect(manager.childRef).toBe(manager.children[1])
    } finally {
      await manager.stop()
      await Promise.allSettled(pending)
      await reap(manager.children)
    }
  })

  it('detects premature death from an untrapped signal immediately without waiting for timeout', { timeout: 10_000 }, async () => {
    class UntrappedDaemonManager extends FakeDaemonManager {
      protected override daemonCode(): string {
        return 'setInterval(() => {}, 1000)'
      }
    }
    const manager = new UntrappedDaemonManager()
    try {
      const starting = manager.ensure('/fake/moli', 1).catch((error: unknown) => error)
      await waitForChildren(manager, 1)
      const child = manager.children[0]
      expect(child).toBeDefined()

      // Kill the child with a signal (leaves exitCode null and signalCode non-null)
      const t0 = Date.now()
      child?.kill('SIGTERM')

      const error = await starting
      const elapsed = Date.now() - t0
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toContain('exited prematurely with code SIGTERM')
      // Failed fast on the signal exit instead of polling for the full 5s timeout
      expect(elapsed).toBeLessThan(2_500)
    } finally {
      await manager.killAll()
    }
  })

  it('a superseded start attempt that times out must not kill the replacement daemon', { timeout: 15_000 }, async () => {
    const manager = new FakeDaemonManager()
    const pending: Array<Promise<unknown>> = []
    try {
      // First attempt: child never serves CDP and never becomes ready
      const first = manager.ensure('/fake/moli', 1).catch((error: unknown) => error)
      pending.push(first)
      await waitForChildren(manager, 1)
      const firstChild = manager.children[0]
      expect(firstChild).toBeDefined()

      // A replacement attempt takes over this.child while the first attempt is still polling
      const secondChild = manager['spawnDaemon']('/fake/moli', [])
      manager['child'] = secondChild
      manager['startGeneration']++

      // First attempt times out after 5s; its !ready handler must not kill secondChild!
      const firstError = await first
      expect(firstError).toBeInstanceOf(Error)
      expect((firstError as Error).message).toContain('failed to become ready')

      // Second child must still be alive and retained as the manager child!
      expect(manager.childRef).toBe(secondChild)
      expect(secondChild?.exitCode).toBeNull()
      expect(secondChild?.signalCode).toBeNull()
    } finally {
      await manager.killAll()
      await Promise.allSettled(pending)
    }
  })

  it('drains daemon stdout so a chatty child cannot wedge on a full pipe', { timeout: 20_000 }, async () => {
    const bin = await resolveMoliBinary().catch(() => null)
    if (bin === null) return // binary unavailable in this environment

    const manager = new MoliProcessManager()
    try {
      // A healthy daemon start exercises the piped stdout drain: if stdout
      // were undrained the daemon could wedge once it prints >64KB.
      const endpoint = await manager.ensure(bin, 2)
      expect(endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      const healthy = await checkCdpEndpointHealthy(endpoint, 1_000)
      expect(healthy).toBe(true)

      // Subsequent ensure() within the health-check TTL reuses the live daemon
      // immediately without issuing another /json/version HTTP probe.
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
      try {
        const reused = await manager.ensure(bin, 2)
        expect(reused).toBe(endpoint)
        expect(fetchSpy).not.toHaveBeenCalled()
      } finally {
        fetchSpy.mockRestore()
      }
    } finally {
      await manager.stop()
    }
  })

  it('stop() resolves even when the child ignores SIGTERM and the exit event never fires', { timeout: 10_000 }, async () => {
    // A child that traps SIGTERM and stays alive: stop()'s exit-race promise
    // must still resolve within its hard cap instead of hanging forever.
    const manager = new MoliProcessManager()
    const stubborn = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); process.stderr.write("READY\\n"); setInterval(() => {}, 1000)'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    // Let the child install its SIGTERM trap before we try to stop it.
    await waitForDaemonReady(stubborn)
    // Sneak the child in through the same fields the manager owns.
    ;(manager as unknown as { child: typeof stubborn }).child = stubborn
    ;(manager as unknown as { endpoint: string }).endpoint = 'http://127.0.0.1:1'

    const start = Date.now()
    await manager.stop()
    expect(Date.now() - start).toBeLessThan(8_000)

    // Reap the corpse: a signal-killed child has exitCode null but a signal.
    if (stubborn.exitCode === null && !stubborn.killed) stubborn.kill('SIGKILL')
    await new Promise<void>(resolve => {
      if (stubborn.exitCode !== null || stubborn.signalCode !== null) return resolve()
      stubborn.once('exit', () => resolve())
    })
  })

  it('spawns moli serve with --layout only and decouples HTTP limits from page maxConcurrency', { timeout: 10_000 }, async () => {
    class InstantHealthyManager extends FakeDaemonManager {
      protected override checkEndpointHealthy(): Promise<boolean> {
        return Promise.resolve(true)
      }
    }
    const manager = new InstantHealthyManager()
    try {
      const endpoint = await manager.ensure('/fake/moli', 4)
      expect(endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      expect(manager.spawnedArgs).toHaveLength(1)
      const args = manager.spawnedArgs[0]!
      expect(args[0]).toBe('serve')
      expect(args).toContain('--host')
      expect(args).toContain('127.0.0.1')
      expect(args).toContain('--port')
      expect(args).toContain('--layout')
      expect(args).not.toContain('--resource')
      expect(args).not.toContain('-r')
      expect(args).not.toContain('--http-max-concurrent')
      expect(args).not.toContain('--http-max-host-connections')
    } finally {
      await manager.stop()
      await manager.killAll()
    }
  })

  it('deduplicates concurrent health probes after TTL expiry when daemon is healthy', { timeout: 10_000 }, async () => {
    let releaseProbe!: (healthy: boolean) => void
    let probeCalls = 0
    let readyMode = true

    class ScriptedHealthManager extends FakeDaemonManager {
      protected override checkEndpointHealthy(): Promise<boolean> {
        if (readyMode) return Promise.resolve(true)
        probeCalls++
        return new Promise<boolean>(resolve => { releaseProbe = resolve })
      }
    }

    const manager = new ScriptedHealthManager()
    try {
      const endpoint = await manager.ensure('/fake/moli', 4)
      // Force TTL expiry so the next ensure() calls must re-probe health.
      ;(manager as unknown as { lastHealthyAt: number }).lastHealthyAt = 0
      readyMode = false

      const p1 = manager.ensure('/fake/moli', 4)
      const p2 = manager.ensure('/fake/moli', 4)
      const p3 = manager.ensure('/fake/moli', 4)

      await new Promise(resolve => { setImmediate(resolve) })
      expect(probeCalls).toBe(1)

      releaseProbe(true)
      expect(await Promise.all([p1, p2, p3])).toEqual([endpoint, endpoint, endpoint])
      expect(manager.children).toHaveLength(1)
    } finally {
      await manager.stop()
      await manager.killAll()
    }
  })

  it('concurrent TTL-expiry recovery does not kill or duplicate a fresh replacement daemon', { timeout: 15_000 }, async () => {
    let failFirstEndpoint = ''
    let probeCalls = 0

    class LingeringRecoveryManager extends LingeringFirstDaemonManager {
      protected override checkEndpointHealthy(endpoint: string): Promise<boolean> {
        if (endpoint === failFirstEndpoint) {
          probeCalls++
          return new Promise(resolve => { setTimeout(() => resolve(false), 30) })
        }
        return Promise.resolve(true)
      }
    }

    const manager = new LingeringRecoveryManager()
    try {
      const firstEndpoint = await manager.ensure('/fake/moli', 4)
      await waitForDaemonReady(manager.children[0])

      // Expire TTL and make the first daemon's endpoint fail health probes.
      // Because children[0] lingers 400ms on SIGTERM while children[1] becomes
      // ready immediately, a naive concurrent stop() would either kill
      // children[1] or spawn a third daemon after stop() finishes.
      failFirstEndpoint = firstEndpoint
      ;(manager as unknown as { lastHealthyAt: number }).lastHealthyAt = 0

      const results = await Promise.all([
        manager.ensure('/fake/moli', 4),
        manager.ensure('/fake/moli', 4),
        manager.ensure('/fake/moli', 4),
      ])

      expect(probeCalls).toBe(1)
      expect(manager.children).toHaveLength(2)
      expect(results[0]).not.toBe(firstEndpoint)
      expect(results).toEqual([results[0], results[0], results[0]])
      expect(manager.childRef).toBe(manager.children[1])
      expect(manager.children[1]?.exitCode).toBeNull()
      expect(manager.children[1]?.signalCode).toBeNull()
    } finally {
      await manager.stop()
      await manager.killAll()
    }
  })

  it('restarts the daemon when ensure() is called with a different moliPath', { timeout: 10_000 }, async () => {
    const spawnedPaths: string[] = []
    class PathTrackingManager extends FakeDaemonManager {
      protected override checkEndpointHealthy(): Promise<boolean> {
        return Promise.resolve(true)
      }

      protected override spawnDaemon(moliPath: string, args: string[]) {
        spawnedPaths.push(moliPath)
        return super.spawnDaemon(moliPath, args)
      }
    }

    const manager = new PathTrackingManager()
    try {
      const ep1 = await manager.ensure('/fake/moli-v1')
      expect(manager.currentBinaryPath).toBe('/fake/moli-v1')
      // Same binary path reuses the live daemon.
      expect(await manager.ensure('/fake/moli-v1')).toBe(ep1)
      expect(spawnedPaths).toEqual(['/fake/moli-v1'])

      // Switching binary path recycles the daemon and spawns the new path.
      const ep2 = await manager.ensure('/fake/moli-v2')
      expect(ep2).not.toBe(ep1)
      expect(manager.currentBinaryPath).toBe('/fake/moli-v2')
      expect(spawnedPaths).toEqual(['/fake/moli-v1', '/fake/moli-v2'])
      expect(manager.children[0]?.exitCode !== null || manager.children[0]?.signalCode !== null).toBe(true)
    } finally {
      await manager.stop()
      await manager.killAll()
    }
  })
})
