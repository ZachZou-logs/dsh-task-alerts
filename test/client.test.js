/**
 * Client-half checks, driven by loading the shipped `client.js` into a `vm`
 * sandbox exactly as the Web page does (`window.__ModuleLoader__.load`).
 *
 * The plugin is a plain script, not a module, so it cannot be imported: the
 * sandbox is the honest way to exercise the real file instead of a copy.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

import { apply as applyHost } from '../index.js'

const SOURCE = await readFile(new URL('../client.js', import.meta.url), 'utf8')

/**
 * Read the plugin's own copy tables out of `client.js`.
 *
 * The tables live inside the factory closure and cannot be imported, so they are
 * parsed from the source. Deriving them instead of duplicating them here means a
 * copy change can never leave the tests asserting yesterday's wording.
 * @param table - locale to extract.
 * @returns copy keyed by message name.
 */
function copyOf(table) {
  const block = SOURCE.slice(
    SOURCE.indexOf(`      ${table}: {`),
    SOURCE.indexOf('      },', SOURCE.indexOf(`      ${table}: {`)),
  )
  return Object.fromEntries([...block.matchAll(/^\s{8}(\w+): '(.*)',$/gmu)].map(m => [m[1], m[2]]))
}

const EN = copyOf('en')
const ZH = copyOf('zh')

/**
 * Build one harness around the real Client half.
 * @param options - overrides for the fake Client context.
 * @returns handles to drive the plugin.
 */
function harness(options = {}) {
  const notifications = []
  const notes = []
  const banners = []
  const intervals = []
  const timeouts = []
  const gestures = []
  let now = 1_000_000
  let factory
  let bannerComponent
  let uiSessionArrived = false
  /** Callbacks registered while uiSession was still missing. */
  const parked = []
  const document = {
    documentElement: { lang: 'zh-CN' },
    // Hidden by default: the pre-existing suite describes the background user,
    // whose alert arrives as a desktop toast. Tests for the foreground case call
    // `focus({ visible: true, focused: true })` first.
    visibilityState: 'hidden',
    hidden: true,
    hasFocus: () => false,
  }
  const sandbox = {
    window: {
      focus: () => {},
      __ModuleLoader__: { load: ({ factory: made }) => { factory = made } },
      addEventListener: (_name, fn) => gestures.push(fn),
      removeEventListener: () => {},
    },
    document,
    navigator: { language: 'zh-CN' },
    // Recorded so a test can fire the banner's auto-dismiss deterministically.
    setTimeout: (fn, ms) => { timeouts.push({ fn, ms }); return timeouts.length },
    clearTimeout: (id) => { if (timeouts[id - 1] !== undefined) timeouts[id - 1] = undefined },
    // The escalation sweep owns one interval; the harness keeps its handle so a
    // test can drive that sweep instead of waiting for wall-clock time.
    setInterval: (fn) => { intervals.push(fn); return intervals.length },
    clearInterval: () => {},
    console: {
      warn: (...args) => console.warn(...args),
      // Both levels land in `debugs`: the plugin writes routine startup lines
      // through `note()`, which uses `console.log` on purpose (a browser hides
      // Verbose by default, so a debug-level startup line is invisible and
      // "not running" cannot be told apart from "running silently").
      debug: (...args) => debugs.push(args),
      log: (...args) => debugs.push(args),
      error: (...args) => console.error(...args),
    },
  }
  sandbox.Date = class extends Date { static now() { return now } }
  /** One recorded chime; each entry is the frequency list of one alert. */
  const chimes = []
  sandbox.AudioContext = options.audioThrows
    ? class { constructor() { throw new Error('no audio device') } }
    : class {
      constructor() {
        this.state = 'running'
        this.currentTime = 0
        this.destination = {}
        // Audio is per-call: every fresh context starts a new recorded figure.
        this._notes = []
        chimes.push(this._notes)
      }
      createOscillator() {
        const self = this
        return {
          type: 'sine',
          connect() {},
          start() {},
          stop() {},
          get frequency() {
            return {
              set value(hz) { self._notes.push(hz) },
              get value() { return 0 },
            }
          },
        }
      }
      createGain() {
        return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }
      }
      resume() { return Promise.resolve() }
    }

  sandbox.Notification = class {
    static permission = options.permission ?? (options.denied ? 'denied' : 'granted')
    static requestPermission() {
      return Promise.resolve(options.requestResult ?? 'granted')
    }
    constructor(title, config) {
      this.title = title
      this.body = config?.body
      this.tag = config?.tag
      this.requireInteraction = config?.requireInteraction
      this.renotify = config?.renotify
      this.silent = config?.silent
      this.onclick = undefined
      this.onshow = undefined
      this.onerror = undefined
      this.closed = false
      // Recorded so a test can tell "closed before the next toast existed" from
      // "closed after", which is the difference between the v0.1.0 behaviour and
      // the v0.1.1 bug.
      this.closedAtCreationCount = undefined
      this.creationIndex = notes.length
      this.close = () => {
        if (this.closed) return
        this.closed = true
        this.closedAtCreationCount = notes.length
      }
      notes.push(this)
      notifications.push({
        title,
        body: config?.body,
        tag: config?.tag,
        requireInteraction: config?.requireInteraction,
        renotify: config?.renotify,
        silent: config?.silent,
      })
      // A real platform reports delivery asynchronously through `show`. The
      // default stub stands for a working notification centre; `swallowToasts`
      // models the macOS case where the constructor succeeds and the OS drops
      // the banner without telling the page anything.
      if (!options.swallowToasts) {
        Promise.resolve().then(() => {
          if (this.dropped !== true) this.onshow?.()
        })
      }
    }
  }
  vm.createContext(sandbox)
  vm.runInContext(SOURCE, sandbox)

  const listeners = new Set()
  let statuses = new Map()
  const rows = new Map()
  const service = options.service ?? {
    read: async () => ({
      ok: true,
      value: {
        minSeconds: 8,
        lingerSeconds: 60,
        silentOnFinish: false,
        silentWhenFocused: false,
        ...options.settings,
      },
    }),
  }
  const warnings = []
  const errors = []
  /** Routine startup lines written through console.log / console.debug / logger.info. */
  const debugs = []
  const disposers = []
  const eventListeners = new Map()
  const mounted = []

  const ctx = {
    logger: { warn: (...args) => warnings.push(args), error: (...args) => errors.push(args) },
    get: (key) => {
      if (key === 'remote') {
        if (options.noRemote) return undefined
        return {
          // The Gateway rejects a descriptor missing `service` or `result`
          // before it ever reaches the Host, so the fake enforces the same
          // contract instead of accepting whatever the plugin sends.
          $mount: async (contribution) => {
            mounted.push(contribution)
            for (const descriptor of contribution.descriptors) {
              assert.equal(typeof descriptor.service, 'string', 'a Remote descriptor names its Service')
              assert.equal(typeof descriptor.namespace, 'string', 'a Remote descriptor names its wire namespace')
              assert.equal(typeof descriptor.method, 'string', 'a Remote descriptor names its method')
              assert.ok(descriptor.result !== undefined, 'a Remote descriptor carries a result codec')
              assert.ok(Array.isArray(descriptor.parameters), 'a Remote descriptor lists its parameters')
            }
            return () => {}
          },
          $on: (event, fn) => {
            // `silentEvents` models a Gateway that accepts the subscription but
            // denies every notification, so the callback is never invoked.
            if (!options.silentEvents) eventListeners.set(event, fn)
            return () => {}
          },
          taskAlerts: service,
        }
      }
      if (key === 'remote.taskAlerts') return options.noRemote ? undefined : service
      if (key === 'uiWorkspace') return options.workspace
      // Real Cordis answers `get()` for any provided service, so the optional
      // lookups the plugin makes must resolve the same way here.
      if (key === 'sessions') return options.noSessions ? undefined : ctx.sessions
      if (key === 'locale') return options.noLocale ? undefined : ctx.locale
      if (key === 'uiSession') {
        if (options.noUiSession && !uiSessionArrived) return undefined
        return ctx.uiSession
      }
      if (key === 'slots') return ctx.slots
      return undefined
    },
    // Reactive service gate: installs the callback when the named services are
    // present. The fake provides them all, so it runs immediately — and it must
    // hand back a disposer, exactly as Cordis does.
    inject: (names, callback) => {
      const scope = { ...ctx, logger: ctx.logger, effect: ctx.effect }
      const missing = names.filter(name => ctx.get(name) === undefined)
      if (missing.length > 0) {
        // Cordis re-runs this callback when a missing dependency arrives; the
        // harness replays that by remembering the uninvoked callback.
        parked.push(callback)
        return () => {}
      }
      const made = callback(scope)
      return typeof made === 'function' ? made : () => {}
    },
    // Cordis accepts an async effect body whose resolution is the cleanup;
    // the harness must await it the same way before running the cleanup.
    effect: (fn) => {
      const made = fn()
      if (made !== undefined && typeof made.then === 'function') {
        let cleanup
        const ready = made.then((value) => { cleanup = value }).catch(() => {})
        disposers.push(() => ready.then(() => cleanup?.()))
        return () => {}
      }
      disposers.push(made)
      return made
    },
    locale: {
      register: () => () => {},
      // The real service resolves through the active locale, so the fake must
      // too or an `auto` test cannot tell the two branches apart.
      bind: () => (key, params) => {
        // An unregistered namespace answers with the key, as the real service does.
        if (options.emptyDictionary) return key
        const template = (options.uiLocale ?? 'zh') === 'zh' ? (ZH[key] ?? key) : (EN[key] ?? key)
        return params === undefined
          ? template
          : template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
      },
      getSnapshot: () => ({ active: options.uiLocale ?? 'zh', revision: 1 }),
    },
    sessions: {
      list: {
        getSnapshot: () => ({ byId: Object.fromEntries(rows), ids: [...rows.keys()], phase: 'ready' }),
      },
      // Addresses for subagents that were never opened, so they carry no row.
      subagentAddress: (id) => {
        const parent = options.subagentOf?.[id]
        return parent === undefined
          ? undefined
          : { parentSessionId: parent, childSessionId: id, mode: 'unknown' }
      },
    },
    uiSession: {
      adapter: { current: { getSnapshot: () => ({ key: options.currentSession }) } },
      sessionStatus: {
        subscribe: (fn) => { listeners.add(fn); return () => { listeners.delete(fn) } },
        getSnapshot: () => statuses,
      },
    },
  }

  // The banner needs a React stand-in; only the hooks it uses are exercised.
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useSyncExternalStore: (subscribe, getSnapshot) => {
      void subscribe
      return getSnapshot()
    },
    useCallback: (fn) => fn,
  }
  // A page that already has an alerting instance: the duplicate must stand down.
  if (options.ownerTaken) sandbox.window.__dshTaskAlertsOwner__ = 'v0.4.4'

  const mod = factory((id) => {
    if (id === 'react') {
      if (options.noReact) throw new Error('no module react')
      return React
    }
    throw new Error(`unexpected require ${id}`)
  })
  // `shell.overlay` is where the in-app fallback renders; capture its announcer
  // by running the registered component against its own store.
  ctx.slots = {
    inject: (name, register) => {
      if (name !== 'shell.overlay') return () => {}
      // `register(options, component)` receives the component itself.
      bannerComponent = register()
      return () => {}
    },
    register: (_options, component) => component,
  }
  mod.apply(ctx)

  return {
    notifications,
    notes,
    chimes,
    /** The page-level object, shared by a second harness in the duplicate test. */
    window: sandbox.window,
    mounted,
    /**
     * Fire the one-shot user gesture the permission request waits for.
     * A real browser updates `Notification.permission` when the prompt is
     * granted; the fake must do the same or a deferred alert cannot be replayed.
     */
    gesture() {
      if ((options.requestResult ?? 'granted') === 'granted') {
        sandbox.Notification.permission = 'granted'
      }
      for (const entry of [...gestures]) entry()
    },
    /** How many one-shot gesture listeners are installed. */
    get gestureCount() { return gestures.length },
    /** Run the escalation sweep once, as the plugin's own interval would. */
    sweep() { for (const fn of [...intervals]) fn() },
    /** Pending timeouts, for asserting configured delays. */
    get timeouts() { return timeouts },
    /**
     * Fire the hand-off grace timer, as the browser would after its delay.
     * Completion alerts are deferred by it, so tests drive it explicitly.
     */
    settleAlerts() { for (const entry of [...timeouts]) { if (entry !== undefined && entry.ms === 400) entry.fn() } },
    /**
     * Fire the toast delivery watch, as the browser would once the grace
     * window closes without the platform reporting `show`.
     */
    settleDelivery() { for (const entry of [...timeouts]) { if (entry !== undefined && entry.ms === 1500) entry.fn() } },
    /** Fire every pending timeout, as the browser would after its delay. */
    flushTimeouts() {
      for (const entry of [...timeouts]) {
        if (entry !== undefined) entry.fn()
      }
    },
    /** Deliver uiSession to a plugin that was waiting for it. */
    addUiSession() {
      uiSessionArrived = true
      for (const callback of parked.splice(0)) {
        const scope = { ...ctx, logger: ctx.logger, effect: ctx.effect }
        callback(scope)
      }
    },
    /** The raw component handed to the overlay slot. */
    get bannerComponent() { return bannerComponent },
    /** The banner the overlay component would render right now, if any. */
    banner() {
      if (bannerComponent === undefined) return undefined
      const tree = bannerComponent()
      if (tree === null || tree === undefined) return undefined
      // The component returns a div whose children are the keyframes <style>
      // followed by [heading, body, hint?]. The style element is skipped so the
      // test reads the same fields the user sees.
      const children = (Array.isArray(tree.children) ? tree.children : [])
        .filter(node => node !== null && node !== undefined && node.type !== 'style')
      const textOf = (node) => {
        if (node === undefined || node === null) return undefined
        if (typeof node === 'string') return node
        const value = node.children
        if (Array.isArray(value)) return value.join('')
        return value === undefined ? undefined : String(value)
      }
      return {
        heading: textOf(children[0]),
        body: textOf(children[1]),
        hint: textOf(children[2]),
        accent: children[0]?.props?.style?.color,
        surface: tree.props?.style?.background,
        border: tree.props?.style?.border,
      }
    },
    /** Click the banner the way a user would. */
    clickBanner() {
      const tree = bannerComponent?.()
      tree?.props?.onClick?.()
    },
    /** Notifications raised, as a flat readable list. */
    get raised() { return notifications.map(note => `${note.title} | ${note.body}`) },
    warnings,
    errors,
    debugs,
    mod,
    rows,
    disposers,
    /** Deliver a forwarded Host failure. */
    emitError: (sessionId, message) => eventListeners.get('api-session/error')?.(sessionId, message),
    /** Simulate the user bringing the window forward on a session. */
    focus: ({ visible = true, focused = true } = {}) => {
      document.visibilityState = visible ? 'visible' : 'hidden'
      document.hidden = !visible
      document.hasFocus = () => focused
    },
    /** Activate the click handler of one raised notification. */
    click: (index) => { notes[index].onclick?.() },
    /**
     * Publish one status snapshot and let subscribers run.
     * @param entries - `[sessionId, status]` pairs.
     */
    publish(entries) {
      // A live transition reaches the Client twice: the Host's
      // `api-session/status` event, then the merged snapshot. The snapshot is
      // folded first so the opening baseline exists before any event arrives.
      const changes = []
      for (const [sessionId, status] of entries) {
        const before = statuses.get(sessionId)
        if (status.running !== undefined && status.running !== before?.running) {
          changes.push([sessionId, status.running])
        }
      }
      if (options.grantFirst) {
        for (const [sessionId, running] of changes) {
          eventListeners.get('api-session/status')?.(sessionId, running)
        }
      }
      statuses = new Map(entries)
      for (const fn of [...listeners]) fn()
      if (!options.grantFirst) {
        for (const [sessionId, running] of changes) {
          eventListeners.get('api-session/status')?.(sessionId, running)
        }
      }
    },
    /**
     * Apply a list reconcile: it rewrites the merged snapshot but the Host
     * emits no `api-session/status` for it. This is what a lagging list row
     * looks like, and it must never announce a turn a second time.
     * @param entries - `[sessionId, status]` pairs.
     */
    reconcile(entries) {
      statuses = new Map(entries)
      for (const fn of [...listeners]) fn()
    },
    /** Establish the opening baseline with nothing running. */
    baseline() {
      this.publish([['s1', { running: false, pendingInteraction: undefined }]])
    },
    /** Record a turn this page actually watched start. */
    startTurn(sessionId = 's1') {
      this.publish(this.entriesWith(sessionId, { running: true, pendingInteraction: undefined }))
    },
    /** Finish a watched turn. */
    finishTurn(sessionId = 's1') {
      this.publish(this.entriesWith(sessionId, { running: false, pendingInteraction: undefined }))
      // The plugin defers a completion by one grace window so a hand-off can
      // claim the turn; the harness settles it like the browser would.
      this.settleAlerts()
    },
    /** Current statuses with one session replaced. */
    entriesWith(sessionId, status) {
      const next = new Map(statuses)
      next.set(sessionId, status)
      return [...next]
    },
    /**
     * Advance the fake clock.
     * @param ms - milliseconds to add.
     */
    advance(ms) { now += ms },
    /** Tear the plugin down the way a reload does. */
    async dispose() {
      for (const off of [...disposers].reverse()) {
        const result = typeof off === 'function' ? off() : undefined
        if (result !== undefined && typeof result.then === 'function') await result
      }
    },
  }
}

/** Let the plugin's async install settle. */
const settle = () => new Promise(resolve => setImmediate(resolve))

test('the Client mounts the same descriptor the Host registers', async () => {
  const h = harness()
  await settle()
  assert.equal(h.mounted.length, 1, 'the settings endpoint must be mounted exactly once')
  const clientDescriptor = h.mounted[0].descriptors[0]

  const registered = []
  const ctx = {
    inject: (_services, callback) => callback(ctx),
    provide: () => () => {},
    typert: { register: (contribution) => { registered.push(contribution); return () => {} } },
  }
  applyHost(ctx, {})
  const hostDescriptor = registered[0].invocations[0]

  // The two halves must agree, or the mount silently addresses nothing.
  for (const field of ['id', 'service', 'namespace', 'method']) {
    assert.equal(clientDescriptor[field], hostDescriptor[field], `descriptor ${field} must match the Host`)
  }
  // The Client descriptor is built in the vm realm, so compare it structurally
  // by value rather than by prototype identity.
  const plain = (value) => JSON.parse(JSON.stringify(value))
  assert.deepEqual(plain(clientDescriptor.invocation), plain(hostDescriptor.invocation))
  assert.deepEqual(plain(clientDescriptor.result), plain(hostDescriptor.result))
  assert.deepEqual(plain(clientDescriptor.parameters), plain(hostDescriptor.parameters))
})

test('the opening snapshot is a baseline, never a burst', async () => {
  const h = harness()
  await settle()
  h.publish([['s1', { running: false, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.deepEqual(h.notifications, [], 'a wait that predates the page must not alert')
})

test('alerts on a pending request raised after the baseline', async () => {
  const h = harness()
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.equal(h.notifications.length, 1)
  assert.equal(h.notifications[0].title, ZH.approval)
  // One fixed tag: Windows opens a channel per new tag and drops toasts once
  // those run out, so keying the tag by session breaks delivery there.
  assert.equal(h.notifications[0].tag, 'task-alerts')
})

test('a replacement request of the same kind alerts again', async () => {
  const h = harness()
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  h.notifications.length = 0
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k2' } }]])
  assert.equal(h.notifications.length, 1, 'a fresh key is a fresh request')
})

test('repeating the same pending request stays silent', async () => {
  const h = harness()
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  h.notifications.length = 0
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.deepEqual(h.notifications, [])
})

test('a turn shorter than minSeconds stays silent', async () => {
  const h = harness()
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(1000)
  h.finishTurn()
  assert.deepEqual(h.notifications, [])
})

test('a long turn alerts once it finishes', async () => {
  const h = harness()
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.finishTurn()
  assert.equal(h.notifications.length, 1)
  assert.equal(h.notifications[0].title, ZH.done)
})

test('a turn already running when the page opens is treated as long', async () => {
  const h = harness({ settings: { minSeconds: 600 } })
  await settle()
  // The turn is already in flight in the OPENING snapshot, so its start is unknown.
  h.publish([['s1', { running: true, pendingInteraction: undefined }]])
  h.advance(1000)
  h.finishTurn()
  assert.equal(h.notifications.length, 1, 'an unobserved start must not be read as a short turn')
})

test('a row that first appears already running is treated as long', async () => {
  const h = harness({ settings: { minSeconds: 600 } })
  await settle()
  h.baseline()
  // A turn started elsewhere (another window, a resumed session) shows up here
  // already running: its start was never observed, so it must not count as short.
  h.publish(h.entriesWith('s9', { running: true, pendingInteraction: undefined }))
  h.advance(1000)
  h.publish(h.entriesWith('s9', { running: false, pendingInteraction: undefined }))
  h.settleAlerts()
  assert.equal(h.notifications.length, 1)
})

test('the default copy is Chinese even in an English UI', async () => {
  const h = harness({ uiLocale: 'en' })
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.equal(h.notifications[0].title, ZH.approval)
  assert.match(String(h.notifications[0].body), /[\u4e00-\u9fa5]/, 'the body is Chinese too')
})

test('language: en renders English even in a Chinese UI', async () => {
  const h = harness({ settings: { language: 'en' }, uiLocale: 'zh' })
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.equal(h.notifications[0].title, EN.approval)
  assert.doesNotMatch(String(h.notifications[0].body), /[\u4e00-\u9fa5]/, 'no Chinese may leak into an English toast')
})

test('language: auto follows the DSH UI locale', async () => {
  const h = harness({ settings: { language: 'auto' }, uiLocale: 'zh' })
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.equal(h.notifications[0].title, ZH.approval)

  const english = harness({ settings: { language: 'auto' }, uiLocale: 'en' })
  await settle()
  english.baseline()
  english.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.equal(english.notifications[0].title, EN.approval)
})

test('auto mode in an unshipped locale falls back to English, not a bare key', async () => {
  // `fr` ships no copy here; DSH's own fallback convention is English, so an
  // auto-mode toast should follow it rather than Chinese or a raw copy key.
  const h = harness({ settings: { language: 'auto' }, uiLocale: 'fr', emptyDictionary: true })
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.equal(h.notifications[0].title, EN.approval)
  assert.notEqual(h.notifications[0].title, 'approval')
})

test('an unknown language falls back to Chinese', async () => {
  const h = harness({ settings: { language: 'klingon' } })
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.equal(h.notifications[0].title, ZH.approval)
})

test('silentOnFinish mutes completions but keeps waits', async () => {
  const h = harness({ settings: { silentOnFinish: true } })
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.finishTurn()
  assert.deepEqual(h.notifications, [])
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'question', key: 'q1' } }]])
  assert.equal(h.notifications.length, 1)
})

test('the configured thresholds reach the watcher', async () => {
  const h = harness({ settings: { minSeconds: 120 } })
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(30_000)
  h.finishTurn()
  assert.deepEqual(h.notifications, [], 'minSeconds must come from the Host, not the fallback')
})

test('a broken settings endpoint warns instead of failing silently', async () => {
  const h = harness({ service: { read: async () => { throw new Error('nope') } } })
  await settle()
  assert.ok(
    h.warnings.some(args => args.some(a => String(a).includes('could not read settings'))),
    'the failure must be reported',
  )
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.equal(h.notifications.length, 1, 'the plugin still works on its defaults')
})

test('a missing Remote service is reported, not swallowed', async () => {
  const h = harness({ noRemote: true })
  await settle()
  assert.ok(
    h.warnings.some(args => args.some(a => String(a).includes('could not read settings'))),
    'the failure must be reported',
  )
})

test('a refused read falls back to defaults', async () => {
  const h = harness({ service: { read: async () => ({ ok: false, error: { code: 'denied' } }) } })
  await settle()
  assert.ok(
    h.warnings.some(args => args.some(a => String(a).includes('could not read settings'))),
    'the refusal must be reported',
  )
})

test('the focused session is muted when silentWhenFocused is on', async () => {
  const h = harness({ settings: { silentWhenFocused: true }, currentSession: 's1' })
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.equal(h.notifications.length, 1, 'a hidden window still alerts')

  h.focus({ visible: true, focused: true })
  h.notifications.length = 0
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k2' } }]])
  assert.deepEqual(h.notifications, [], 'watching the same session needs no toast')
})

test('another session still alerts while the window is focused', async () => {
  // `silentWhenFocused` only mutes the session being watched; a different
  // session must still be announced. With DSH in the foreground the visible
  // channel is the in-app banner, because macOS files a foreground toast into
  // Notification Center without raising a banner.
  const h = harness({ settings: { silentWhenFocused: true }, currentSession: 's1' })
  await settle()
  h.focus({ visible: true, focused: true })
  h.baseline()
  h.publish([['s2', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  const banner = h.banner()
  assert.ok(banner !== undefined, 'the other session is announced where it can be seen')
  assert.equal(banner.heading, ZH.approval)
})

test('silentWhenFocused off still announces while focused', async () => {
  // Watching the session is not a reason to stay silent with this setting off.
  // The channel follows the foreground, so the banner carries it.
  const h = harness({ settings: { silentWhenFocused: false }, currentSession: 's1' })
  await settle()
  h.focus({ visible: true, focused: true })
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  const banner = h.banner()
  assert.ok(banner !== undefined, 'the alert is still shown')
  assert.equal(banner.heading, ZH.approval)
})

test('a failed turn reports failure with its reason', async () => {
  const h = harness()
  await settle()
  h.baseline()
  h.startTurn()
  h.emitError('s1', 'the provider refused the request')
  assert.equal(h.notifications.length, 1)
  assert.equal(h.notifications[0].title, ZH.failed)
  assert.match(String(h.notifications[0].body), /the provider refused the request/)
})

test('subagent transcripts stay silent', async () => {
  const h = harness()
  h.rows.set('sub1', { id: 'sub1', origin: 'subagent', displayTitle: 'researcher' })
  await settle()
  h.publish([['sub1', { running: false, pendingInteraction: undefined }]])
  h.publish([['sub1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.deepEqual(h.notifications, [])
})

test('the session title reaches the body and long titles are clipped', async () => {
  const h = harness()
  h.rows.set('s1', { id: 's1', displayTitle: 'x'.repeat(200) })
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.finishTurn()
  const body = String(h.notifications[0].body)
  assert.ok(body.length < 240, `the title must be clipped, got ${String(body.length)} chars`)
  assert.ok(body.startsWith('任务：xxx'), 'the body keeps a clipped prefix of the title')
  // Completion also carries the duration, which is what makes a long run legible.
  assert.match(body, /用时：/u)
})

test('clicking a notification opens the session', async () => {
  const opened = []
  const h = harness({ workspace: { openSession: (id) => opened.push(id) } })
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.equal(h.notifications.length, 1)
  h.click(0)
  assert.deepEqual(opened, ['s1'])
})

test('disposal removes the watcher and its timers', async () => {
  const h = harness()
  await settle()
  await h.dispose()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.deepEqual(h.notifications, [], 'a disposed plugin must stop alerting')
})

// ---------------------------------------------------------------------------
// Duration, escalation, quiet hours, muting, and the in-app fallback
// ---------------------------------------------------------------------------

/**
 * Establish one watched turn that ends after `ms`, and return the toast.
 * @param h - harness.
 * @param ms - how long the turn ran.
 * @returns the single raised notification.
 */
async function finishAfter(h, ms) {
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(ms)
  h.finishTurn()
  return h.notifications.at(-1)
}

test('a completion carries how long the turn ran', async () => {
  const h = harness()
  const note = await finishAfter(h, 754_000)
  assert.match(String(note.body), /用时：12 分 34 秒/u)
})

test('a turn under a minute reads in seconds', async () => {
  const h = harness()
  const note = await finishAfter(h, 45_000)
  assert.match(String(note.body), /用时：45 秒/u)
})

test('an hour-long turn reads in hours and minutes', async () => {
  const h = harness()
  const note = await finishAfter(h, 3_720_000)
  assert.match(String(note.body), /用时：1 小时 2 分/u)
})

test('showDuration: false keeps the plain completion copy', async () => {
  const h = harness({ settings: { showDuration: false } })
  const note = await finishAfter(h, 754_000)
  assert.equal(String(note.body), '任务：会话 s1')
})

test('an unobserved start reports no misleading duration', async () => {
  const h = harness()
  await settle()
  // The turn was already running when the page opened, so its length is unknown.
  h.publish([['s1', { running: true, pendingInteraction: undefined }]])
  h.finishTurn()
  assert.doesNotMatch(String(h.notifications[0].body), /用时/u)
})

test('a wait that goes unanswered is reminded exactly once', async () => {
  const h = harness({ settings: { remindAfterSeconds: 180 } })
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.equal(h.notifications.length, 1, 'the first alert is immediate')

  h.advance(60_000)
  h.sweep()
  assert.equal(h.notifications.length, 1, 'too early for the reminder')

  h.advance(180_000)
  h.sweep()
  assert.equal(h.notifications.length, 2, 'the reminder fires')
  assert.equal(h.notifications[1].title, ZH.stillWaiting)
  assert.match(String(h.notifications[1].body), /已等待/u)

  h.advance(600_000)
  h.sweep()
  h.sweep()
  assert.equal(h.notifications.length, 2, 'a second reminder would be nagging')
})

test('answering the wait cancels its pending reminder', async () => {
  const h = harness({ settings: { remindAfterSeconds: 60 } })
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  h.publish([['s1', { running: true, pendingInteraction: undefined }]])
  const before = h.notifications.length
  h.advance(600_000)
  h.sweep()
  assert.equal(h.notifications.length, before)
})

test('a new wait gets its own reminder', async () => {
  const h = harness({ settings: { remindAfterSeconds: 60 } })
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  h.advance(120_000)
  h.sweep()
  const afterFirst = h.notifications.length
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'question', key: 'q1' } }]])
  h.advance(120_000)
  h.sweep()
  assert.equal(h.notifications.length, afterFirst + 2, 'the question alerts, then is reminded')
})

test('remindAfterSeconds: 0 disables the reminder entirely', async () => {
  const h = harness({ settings: { remindAfterSeconds: 0 } })
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  h.advance(3_600_000)
  h.sweep()
  assert.equal(h.notifications.length, 1)
})

test('quiet hours suppress the desktop banner but keep the in-app one', async () => {
  // 2026-11-26T21:26 local; a range covering the whole day is unambiguous.
  const h = harness({ settings: { quietHours: '00:00-23:59' } })
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.deepEqual(h.notifications, [], 'no desktop banner during quiet hours')
  const banner = h.banner()
  assert.ok(banner !== undefined, 'the in-app banner still reports it')
  assert.equal(banner.heading, ZH.approval)
})

test('quiet hours outside the range do not suppress', async () => {
  const h = harness({ settings: { quietHours: '00:00-00:01' } })
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.equal(h.notifications.length, 1)
})

test('a muted session never notifies', async () => {
  const h = harness({ settings: { mutedSessions: ['s1'] } })
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.deepEqual(h.notifications, [])
  assert.equal(h.banner(), undefined, 'muted means silent everywhere')
})

test('muting matches by id prefix so a short id is enough', async () => {
  const h = harness({ settings: { mutedSessions: ['abc123'] } })
  await settle()
  h.baseline()
  h.publish([['abc123def456', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.deepEqual(h.notifications, [])
})

test('an unmuted session next to a muted one still notifies', async () => {
  const h = harness({ settings: { mutedSessions: ['s1'] } })
  await settle()
  h.baseline()
  h.publish([
    ['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }],
    ['s2', { running: true, pendingInteraction: { kind: 'approval', key: 'k2' } }],
  ])
  assert.equal(h.notifications.length, 1)
})

test('a refused notification permission falls back to the in-app banner', async () => {
  const h = harness({ denied: true })
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.deepEqual(h.notifications, [], 'the OS refused the banner')
  const banner = h.banner()
  assert.ok(banner !== undefined, 'so DSH shows one instead')
  assert.equal(banner.body, '任务：会话 s1\n状态：等待你确认')
})

test('the foreground rule still shows a banner when inAppFallback is off', async () => {
  // In the foreground the toast is skipped BY DESIGN (macOS cannot show it), so
  // honouring `inAppFallback: false` there would leave the alert with nothing
  // but the chime — a silent feature. The setting governs a toast that was
  // attempted and failed, not the foreground rule.
  const h = harness({ currentSession: 's1', settings: { inAppFallback: false } })
  h.focus({ visible: true, focused: true })
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.finishTurn()
  const banner = h.banner()
  assert.ok(banner !== undefined, 'the foreground alert must still be visible')
  assert.equal(banner.heading, ZH.done)
})

test('inAppFallback: false leaves a refused notification silent', async () => {
  const h = harness({ denied: true, settings: { inAppFallback: false } })
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.equal(h.banner(), undefined)
})

test('a delivered desktop notification raises no second in-app banner', async () => {
  // Two popups for one event is noise, not redundancy. The banner is the
  // fallback for a notification that could not be raised at all.
  const h = harness()
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.equal(h.notifications.length, 1, 'the desktop banner is raised')
  assert.equal(h.banner(), undefined, 'and the in-app copy stays out of the way')
})

test('clicking the in-app banner opens the session and dismisses it', async () => {
  const opened = []
  const h = harness({ denied: true, workspace: { openSession: (id) => opened.push(id) } })
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.ok(h.banner() !== undefined)
  h.clickBanner()
  assert.deepEqual(opened, ['s1'])
  assert.equal(h.banner(), undefined, 'the banner is dismissed after the click')
})

test('the banner colours itself by alert kind', async () => {
  // Every alert used to share one warning colour, so a completed task and a
  // failure looked identical at a glance. The accent now follows the kind.
  const cases = [
    ['done', 'var(--dsw-alias-state-success-primary)'],
    ['approval', 'var(--dsw-alias-state-warn-primary)'],
  ]
  for (const [kind, expected] of cases) {
    const h = harness()
    h.focus({ visible: true, focused: true })
    await settle()
    h.baseline()
    if (kind === 'done') {
      h.startTurn()
      h.advance(60_000)
      h.finishTurn()
    } else {
      h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
    }
    const banner = h.banner()
    assert.ok(banner !== undefined, `${kind} must show a banner in the foreground`)
    assert.equal(banner.accent, expected, `${kind} must use its own accent`)
  }
})

test('a failure banner uses the error accent', async () => {
  const h = harness()
  h.focus({ visible: true, focused: true })
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.emitError('s1', 'provider exploded')
  const banner = h.banner()
  assert.ok(banner !== undefined, 'a failure is announced')
  assert.equal(banner.accent, 'var(--dsw-alias-state-error-primary)')
})

test('the banner carries no explanatory footer', async () => {
  // The footer ("system notifications may have been suppressed") explained an
  // implementation detail the user cannot act on, and the banner is already
  // self-evident. It was removed, so the notice stays two short blocks.
  const h = harness({ currentSession: 's1' })
  h.focus({ visible: true, focused: true })
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  const banner = h.banner()
  assert.ok(banner !== undefined)
  assert.equal(banner.hint, undefined, 'no footer line is rendered')
})


test('a stale list reconcile does not announce a finished turn twice', async () => {
  const h = harness()
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(120_000)
  h.finishTurn()
  assert.equal(h.notifications.length, 1)

  // The Host's list comes back one round trip behind and reports the finished
  // turn as running again, then corrects itself. No event is emitted for this.
  h.reconcile([['s1', { running: true, pendingInteraction: undefined }]])
  h.reconcile([['s1', { running: false, pendingInteraction: undefined }]])
  assert.equal(h.notifications.length, 1, 'a reconcile is not a turn')
})

test('a failing turn reports failure only, never also completion', async () => {
  const h = harness()
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(120_000)
  h.emitError('s1', 'provider refused')
  h.finishTurn()
  assert.equal(h.notifications.length, 1)
  assert.equal(h.notifications[0].title, ZH.failed)
})

test('two genuinely separate turns each alert', async () => {
  const h = harness()
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.finishTurn()
  h.advance(60_000)
  h.startTurn()
  h.advance(60_000)
  h.finishTurn()
  assert.equal(h.notifications.length, 2)
})

test('a retry a moment after a finish still alerts', async () => {
  // Guards against absorbing real work as a "replay": the identity of the turn
  // is what matters, not how recently the previous one ended.
  const h = harness()
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(30_000)
  h.finishTurn()
  h.advance(1_000)
  h.startTurn()
  h.advance(30_000)
  h.finishTurn()
  assert.equal(h.notifications.length, 2)
})

test('an unlisted subagent stays silent', async () => {
  const h = harness({ subagentOf: { child: 'parent' } })
  await settle()
  h.publish([
    ['parent', { running: false, pendingInteraction: undefined }],
    ['child', { running: false, pendingInteraction: undefined }],
  ])
  h.publish([
    ['parent', { running: true, pendingInteraction: undefined }],
    ['child', { running: true, pendingInteraction: undefined }],
  ])
  h.advance(60_000)
  h.publish([
    ['parent', { running: false, pendingInteraction: undefined }],
    ['child', { running: false, pendingInteraction: undefined }],
  ])
  h.settleAlerts()
  // Only the parent's completion is worth a toast.
  assert.equal(h.notifications.length, 1)
  assert.equal(h.notifications[0].title, ZH.done)
})

test('a watched turn still announces with the shipped defaults', async () => {
  // The regression this guards: with `silentWhenFocused` on by default, asking a
  // question and watching it run — the ordinary case — produced no alert at all.
  //
  // The channel depends on the foreground: macOS files a foreground toast into
  // Notification Center without a banner, so the banner is what the user sees.
  const h = harness({ currentSession: 's1', uiLocale: 'zh' })
  h.focus({ visible: true, focused: true })
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.finishTurn()
  const banner = h.banner()
  assert.ok(banner !== undefined, 'watching the session is not a reason to stay silent')
  assert.equal(banner.heading, ZH.done)
})

test('a turn finishing while the window is in the background uses a desktop toast', async () => {
  // The case this plugin exists for: the user is in another app, so the toast is
  // the only channel that can reach them. It must not be replaced by a banner
  // they cannot see.
  const h = harness({ currentSession: 's1', uiLocale: 'zh' })
  h.focus({ visible: false, focused: false })
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.finishTurn()
  assert.equal(h.notifications.length, 1, 'a background window gets the desktop toast')
  assert.equal(h.notifications[0].title, ZH.done)
  assert.equal(h.banner(), undefined, 'and no banner the user cannot see')
})

test('a turn finishing in the foreground avoids an invisible desktop toast', async () => {
  // macOS files a foreground toast into Notification Center without a banner,
  // so posting one would be a silent no-op and the banner would never appear.
  // The banner is used instead, and the toast is skipped.
  const h = harness({ currentSession: 's1', uiLocale: 'zh' })
  h.focus({ visible: true, focused: true })
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.finishTurn()
  assert.equal(h.notifications.length, 0, 'the toast would be invisible, so it is skipped')
  const banner = h.banner()
  assert.ok(banner !== undefined, 'the alert is shown where it can be seen')
  assert.equal(banner.heading, ZH.done)
})

test('a missing React never stops the notification watcher', async () => {
  // The banner is optional; failing to build it must not take the watcher down.
  const h = harness({ noReact: true })
  await settle()
  assert.equal(h.errors.length, 0, 'apply must not throw')
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.finishTurn()
  assert.equal(h.notifications.length, 1)
})

test('a shell without the locale service still notifies', async () => {
  // Declaring a service in `inject` PARKS the plugin until that service exists.
  // Anything optional must therefore be read through `get()`, or a shell that
  // never provides it silences the plugin forever with no error at all.
  const h = harness({ noLocale: true })
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.finishTurn()
  assert.equal(h.notifications.length, 1, 'the bundled Chinese copy needs no service')
})

test('a shell without the sessions service still notifies', async () => {
  const h = harness({ noSessions: true })
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.finishTurn()
  assert.equal(h.notifications.length, 1)
  // The title falls back to the short id rather than dropping the alert.
  assert.match(String(h.notifications[0].body), /会话 s1/u)
})

test('the plugin declares only the services it truly cannot work without', async () => {
  // Guards the class of bug where a declared service parks the whole plugin
  // until that service exists — silently and permanently.
  //
  // The previous version of this test read /inject:\s*\[...\]/ over the whole
  // file, which matched a COMMENT at the top of `apply` and therefore passed no
  // matter what the real declaration said. Anchor on the actual `return` block
  // so the assertion always describes the code that ships.
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  const declared = /return \{\s*(?:\/\/[^\n]*\n\s*)*inject:\s*\[([^\]]*)\]/u.exec(source)
  assert.ok(declared !== null, 'the plugin must declare an inject list on its plugin object')
  const names = [...declared[1].matchAll(/'([^']+)'/gu)].map(m => m[1])
  // Both are hard requirements: without uiSession there is nothing to observe,
  // and without sessions the alert cannot even name the session it is about.
  assert.deepEqual(names, ['uiSession', 'sessions'])
})

test('a Client without uiSession reports instead of going quiet', async () => {
  // Silence here is the worst outcome: the plugin would simply never install.
  const h = harness({ noUiSession: true })
  await settle()
  const reported = [...h.warnings, ...h.errors].some(
    args => args.some(arg => String(arg).includes('uiSession')),
  )
  assert.ok(reported, 'the missing status source must be reported, not swallowed')
})


test('a status source that arrives after apply still installs the watcher', async () => {
  // With `inject: []`, `apply` can run before `uiSession` exists. A one-shot
  // lookup would leave the plugin permanently idle, which looks exactly like
  // "notifications are broken".
  const h = harness({ noUiSession: true })
  await settle()
  assert.equal(h.notifications.length, 0)

  h.addUiSession()
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.finishTurn()
  assert.equal(h.notifications.length, 1, 'the watcher must install once the service arrives')
})

test('the overlay receives a component, not a function returning one', async () => {
  // `slots.register(options, component)` takes the component itself. Wrapping it
  // as `() => component()` makes React render a function child and throw, which
  // silently removes the only visible fallback the plugin has.
  const h = harness({ denied: true })
  await settle()
  assert.equal(typeof h.bannerComponent, 'function')
  // Rendering must return an element or null — never another function.
  const rendered = h.bannerComponent()
  assert.ok(
    rendered === null || typeof rendered !== 'function',
    'the registered value must be a component, not a component factory',
  )
})

test('startup names the services the shell actually provides', async () => {
  // The diagnosis this plugin lacked for three releases: "no notification"
  // could not be told apart from "never installed".
  const h = harness()
  await settle()
  const line = [...h.debugs].map(args => args.join(' ')).find(text => text.includes('started;'))
  assert.ok(line !== undefined, 'startup must announce itself')
  for (const name of ['uiSession', 'sessions', 'locale', 'slots']) {
    assert.match(line, new RegExp(`\\b${name}\\b`), `${name} must be listed when present`)
  }
})

test('a shell with nothing available still reports rather than staying mute', async () => {
  const h = harness({ noUiSession: true, noRemote: true, noSessions: true, noLocale: true })
  await settle()
  const text = [...h.debugs, ...h.warnings].map(args => args.join(' ')).join('\n')
  assert.match(text, /started;/, 'it must still announce that it started')
  assert.match(text, /uiSession/, 'and name the missing status source')
})

test('the in-app banner retires on its own', async () => {
  // A banner that never leaves would sit over the app for the rest of the
  // session, which is worse than no banner at all.
  const h = harness({ denied: true })
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.ok(h.banner() !== undefined, 'it appears first')
  h.flushTimeouts()
  assert.equal(h.banner(), undefined, 'and then dismisses itself')
})

test('the banner hold time follows lingerSeconds', async () => {
  const h = harness({ denied: true, settings: { lingerSeconds: 42 } })
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.ok(
    h.timeouts.some(entry => entry !== undefined && entry.ms === 42_000),
    'the configured linger must govern the banner too',
  )
})

test('an alert plays a chime by default', async () => {
  const h = harness()
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.finishTurn()
  const played = h.chimes.flat()
  assert.ok(played.length > 0, 'a completion must make a sound')
  assert.deepEqual(played, [784, 1047], 'the completion figure is a rising pair')
})

test('a wait and a failure use their own figures', async () => {
  const h = harness()
  await settle()
  h.baseline()
  h.publish([['s1', { running: true, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  // The plugin reuses one AudioContext, so the mock records a running log;
  // each figure is the last pair of notes.
  assert.deepEqual(h.chimes.at(-1).slice(-2), [880, 880], 'waiting repeats one note')

  h.emitError('s1', 'boom')
  assert.deepEqual(h.chimes.at(-1).slice(-2), [523, 392], 'failure falls')
})

test('sound: false keeps alerts silent', async () => {
  const h = harness({ settings: { sound: false } })
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.finishTurn()
  assert.equal(h.notifications.length, 1, 'the alert itself still happens')
  assert.deepEqual(h.chimes, [], 'but makes no sound')
})

test('quiet hours silence the chime too', async () => {
  const h = harness({ settings: { quietHours: '00:00-23:59' } })
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.finishTurn()
  assert.deepEqual(h.chimes, [], 'a quiet range means quiet everywhere')
})

test('a broken AudioContext never blocks the alert', async () => {
  // Audio is the most optional piece of the plugin; it must not be able to
  // take a notification down with it.
  const h = harness({ audioThrows: true })
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.finishTurn()
  assert.equal(h.notifications.length, 1, 'the notification still lands')
  assert.deepEqual(h.chimes, [], 'and no sound was attempted')
})

test('the settled permission result is reported, not assumed', async () => {
  // Safari answers 'denied' with no prompt, and once that is recorded the
  // origin never gets asked again. Only the settled value tells the user what
  // to change in Site Settings.
  const h = harness({ permission: 'default', requestResult: 'denied' })
  await settle()
  h.gesture()
  // The settled permission arrives on a promise, so give the microtask queue a
  // real turn rather than a single immediate.
  await new Promise(resolve => setTimeout(resolve, 20))
  const text = [...h.warnings].map(args => args.join(' ')).join('\n')
  assert.match(text, /settled as "denied"/, 'the refusal must be named')
})

test('a subscription that delivers nothing still falls back to the snapshot', async () => {
  // `$on` returning a disposer proves only that "subscribe" was accepted. The
  // Gateway may still deny every event on resource grounds, or forward nothing.
  // Treating that as authoritative disables the snapshot fallback and silences
  // the plugin forever — which is exactly the failure this guards.
  const h = harness({ silentEvents: true })
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(120_000)
  h.finishTurn()
  assert.equal(h.notifications.length, 1, 'the snapshot must remain a working source')
})

test('a delivered event still suppresses duplicate reconcile alerts', async () => {
  // The counterpart: once a real event arrives the stream IS authoritative, so
  // a stale list reconcile must not re-announce the finished turn.
  const h = harness()
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(120_000)
  h.finishTurn()
  assert.equal(h.notifications.length, 1)
  h.reconcile([['s1', { running: true, pendingInteraction: undefined }]])
  h.reconcile([['s1', { running: false, pendingInteraction: undefined }]])
  assert.equal(h.notifications.length, 1, 'a reconcile is not a turn')
})

test('a turn that stops to ask alerts once, not twice', async () => {
  // The agent goes idle while a request is pending, so a hand-off produces both
  // a `running: false` and a pending interaction. Reporting "finished" after
  // "approval needed" describes one event as two.
  const h = harness()
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.publish([['s1', { running: false, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  h.settleAlerts()
  assert.equal(h.notifications.length, 1)
  assert.equal(h.notifications[0].title, ZH.approval)
})

test('the hand-off is recognised whichever arrives first', async () => {
  // The event stream and the batched snapshot are separate paths; either order
  // must collapse into one alert.
  //
  // The grace window only runs on a visible page: a hidden page settles
  // immediately, because Chromium would throttle the 400ms timer.
  const h = harness({ grantFirst: true })
  h.focus({ visible: true, focused: true })
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.publish([['s1', { running: false, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  h.settleAlerts()
  const banner = h.banner()
  assert.ok(banner !== undefined, 'the completion must not slip out first')
  assert.equal(banner.heading, ZH.approval, 'and the hand-off is what is announced')
})

test('a real completion still alerts after the grace window', async () => {
  // The deferral must not swallow ordinary completions. The page is visible, so
  // the grace timer really runs and the alert is deferred rather than cancelled;
  // on a visible page the channel is the banner.
  const h = harness()
  h.focus({ visible: true, focused: true })
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.publish([['s1', { running: false, pendingInteraction: undefined }]])
  assert.equal(h.banner(), undefined, 'deferred, not cancelled')
  h.settleAlerts()
  const banner = h.banner()
  assert.ok(banner !== undefined, 'and announced once the window passes')
  assert.equal(banner.heading, ZH.done)
})

test('a hidden page announces without waiting on a throttled timer', async () => {
  // Chromium clamps sub-minute timers on hidden pages. The completion path used
  // a 400ms timer to let a hand-off claim the turn first, so on a background
  // window that timer could fire up to a minute late or be dropped when the
  // session state changed — every alert vanished exactly when the user had
  // switched away, which is the one case this plugin exists for.
  //
  // A hidden page must therefore decide immediately, with no timer to throttle.
  const h = harness()
  h.focus({ visible: false, focused: false })
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.publish([['s1', { running: false, pendingInteraction: undefined }]])
  // No `settleAlerts()`: the alert must already be out.
  assert.equal(h.notifications.length, 1, 'the background alert does not wait for a timer')
  assert.equal(h.notifications[0].title, ZH.done)
  assert.equal(h.timeouts.some(entry => entry !== undefined && entry.ms === 400), false,
    'no grace timer is scheduled on a hidden page')
})

test('a second mounted copy of the plugin stays idle', async () => {
  // Two copies each subscribe to the same status source and raise every alert
  // twice: identical title, identical body, same second. That is the exact
  // signature of a duplicated Loader row or a reload that outlived its teardown.
  const second = harness({ ownerTaken: true })
  await settle()

  assert.match(
    [...second.warnings].map(args => args.join(' ')).join('\n'),
    /loaded twice/,
    'the duplicate must say why it is idle',
  )

  second.baseline(); second.startTurn(); second.advance(46_000); second.finishTurn()
  assert.equal(second.notifications.length, 0, 'the duplicate stays silent')
})

// --- Regression tests for the v0.1.1 review fixes ---

test('a wait arriving just after a completion does not double-notify', async () => {
  // The pending interaction can trail the falling edge by more than the grace
  // window. By then the completion may already be on screen; a second "waiting"
  // toast for the same beat would be noise, so it is suppressed.
  const h = harness()
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  // End the turn with no pending interaction; fire the grace timer first.
  h.publish([['s1', { running: false, pendingInteraction: undefined }]])
  h.settleAlerts()
  assert.equal(h.notifications.length, 1, 'one completion is announced')
  assert.equal(h.notifications[0].title, ZH.done)
  // Now the pending request arrives, late.
  h.publish([['s1', { running: false, pendingInteraction: { kind: 'approval', key: 'k1' } }]])
  assert.equal(h.notifications.length, 1, 'the late wait does not add a second toast')
})

test('a new turn starting inside the grace window keeps the earlier completion', async () => {
  // A fast follow-up must not overwrite an unsettled completion claim.
  const h = harness()
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.publish([['s1', { running: false, pendingInteraction: undefined }]])
  // Do not fire the timer; immediately start the next turn.
  h.startTurn()
  assert.equal(h.notifications.length, 1, 'the earlier completion was settled')
  assert.equal(h.notifications[0].title, ZH.done)
})

test('a failed turn seen only through the snapshot still completes on the next turn', async () => {
  // With a live event stream, a failure followed by a snapshot-only start must
  // clear the old failure marker so the next completion is not suppressed.
  const h = harness()
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(120_000)
  h.emitError('s1', 'provider refused')
  // A new turn observed by the snapshot while the stream is live.
  h.reconcile([['s1', { running: true, pendingInteraction: undefined }]])
  h.advance(120_000)
  h.finishTurn()
  assert.deepEqual(
    h.notifications.map(n => n.title),
    [ZH.failed, ZH.done],
    'the failure and the later completion are both reported',
  )
})

test('repeated error events in one turn produce a single failure notification', async () => {
  const h = harness()
  await settle()
  h.baseline()
  h.startTurn()
  h.emitError('s1', 'attempt 1 failed')
  h.emitError('s1', 'attempt 2 failed')
  h.emitError('s1', 'attempt 3 failed')
  assert.equal(h.notifications.length, 1, 'one failure toast per turn')
  assert.match(String(h.notifications[0].body), /attempt 1 failed/)
})

test('a toast the platform swallows does not trigger a duplicate banner', async () => {
  // Electron raises `show` as soon as the toast is handed to the platform, and
  // on macOS it does that even when the system displays nothing. Delivery is
  // therefore NOT inferred from `show`: trusting it suppressed the banner and
  // left the user with a chime and no popup, which is exactly the bug this
  // plugin kept regressing into.
  //
  // The desktop channel is attempted, and the banner stays out of the way
  // because a constructed notification is treated as "sent".
  const h = harness({ swallowToasts: true })
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.finishTurn()
  h.settleDelivery()
  assert.equal(h.notifications.length, 1, 'the desktop channel is attempted')
  assert.equal(h.banner(), undefined, 'one event does not produce two popups')
})

test('a delivered toast raises no second in-app banner', async () => {
  // The other half of the same rule: when the platform does report `show`,
  // showing a banner too would put two popups on screen for one event.
  const h = harness()
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.finishTurn()
  // `show` arrives asynchronously, exactly as the platform reports it.
  await settle()
  h.settleDelivery()
  assert.equal(h.notifications.length, 1)
  assert.equal(h.banner(), undefined, 'delivery is not a reason to stack channels')
})


test('an alert while permission is undecided still uses the desktop channel', async () => {
  // Gating on the permission value is useless under DSH, whose main process
  // answers every non-media permission check with `true`: the page reads
  // 'granted' whatever macOS authorized. Only an explicit refusal stops the
  // attempt, so the toast is raised and the banner is not raised beside it.
  const h = harness({ permission: 'default' })
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.finishTurn()
  assert.equal(h.notifications.length, 1, 'the desktop channel is attempted')
  assert.equal(h.banner(), undefined, 'and no second popup is stacked on it')
})

test('disposing the plugin releases the single-instance claim', async () => {
  const first = harness()
  await settle()
  assert.equal(first.window.__dshTaskAlertsOwner__ !== undefined, true)
  await first.dispose()
  assert.equal(first.window.__dshTaskAlertsOwner__, undefined, 'the marker is freed on teardown')
  // A fresh instance can now claim ownership instead of staying idle forever.
  const second = harness()
  await settle()
  second.baseline(); second.startTurn(); second.advance(46_000); second.finishTurn()
  assert.equal(second.notifications.length, 1, 'the HMR replacement is alive')
})


test('a desktop notification avoids requireInteraction on Windows', async () => {
  // Electron on Windows drops a toast carrying `requireInteraction` when the
  // app has no registered AppUserModelID: it reaches neither the screen nor the
  // Action Center. Omitting the flag keeps the notification recoverable.
  const h = harness()
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.finishTurn()
  assert.equal(h.notifications.length, 1)
  assert.notEqual(h.notifications[0].requireInteraction, true, 'the flag must not be set')
})

test('every alert reuses one fixed tag', async () => {
  // Electron on Windows opens a notification channel per new tag and drops
  // toasts once those channels run out. A tag carrying the session id grows
  // with every session seen, so the fixed tag is what keeps delivery working.
  const h = harness()
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.finishTurn()
  h.advance(5_000)
  h.startTurn()
  h.advance(60_000)
  h.finishTurn()
  assert.equal(h.notifications.length, 2)
  assert.equal(h.notifications[0].tag, 'task-alerts')
  assert.equal(h.notifications[1].tag, 'task-alerts', 'the tag must stay fixed across alerts')
})

test('a toast retires itself after the configured linger', async () => {
  // v0.1.0 closed each toast `lingerSeconds` after raising it, and that is what
  // kept macOS working: a toast left in Notification Center makes every later
  // alert sharing the tag a silent replacement. v0.1.1 dropped the timer.
  //
  // The close must target the notification this call created, never "whatever
  // is live now", or a late timer retires a newer toast.
  const h = harness({ settings: { lingerSeconds: 42 } })
  await settle()
  h.baseline()
  h.startTurn()
  h.advance(60_000)
  h.finishTurn()
  assert.equal(h.notifications.length, 1)
  assert.ok(
    h.timeouts.some(entry => entry !== undefined && entry.ms === 42_000),
    'the linger must schedule a close',
  )
  h.flushTimeouts()
  assert.equal(h.notes[0].closed, true, 'the toast retires itself')
})
