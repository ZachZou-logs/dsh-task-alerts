/**
 * Task alerts — Host half.
 *
 * Resolves the row config and publishes it to the Client module through a small
 * Remote endpoint, so thresholds live in `cordis.patch.yml` instead of being
 * hard-coded in the browser bundle.
 *
 * This file deliberately imports nothing: a linked local bundle resolves its
 * dependencies from the DSH installation and the profile, not from its own
 * directory, so a bare import would fail to load.
 */

/** Schema namespace for this bundle. */
export const name = 'dsh-task-alerts'

/** Cordis service key and Remote wire namespace; the two must agree. */
const NAMESPACE = 'taskAlerts'

/** Keys the row config understands, used to warn about typos. */
const KNOWN_KEYS = Object.freeze([
  'minSeconds',
  'lingerSeconds',
  'silentOnFinish',
  'silentWhenFocused',
  'language',
  'remindAfterSeconds',
  'quietHours',
  'mutedSessions',
  'showDuration',
  'inAppFallback',
  'sound',
])

/** Locales this bundle ships copy for, in preference order. */
export const LANGUAGES = Object.freeze(['en', 'zh'])

/** Notification language when the row does not name one. */
const DEFAULT_LANGUAGE = 'zh'

/** Defaults applied when the row supplies no config. */
export const DEFAULTS = Object.freeze({
  /** Runs shorter than this many seconds stay silent. */
  minSeconds: 8,
  /** How long the in-app banner stays before it retires, in seconds. */
  lingerSeconds: 60,
  /** Mute the "task finished" toast and keep only the waiting ones. */
  silentOnFinish: false,
  /**
   * Mute alerts for the Session already visible in a focused window.
   *
   * Off by default: the point of this plugin is to be told when a turn ends,
   * and "you happen to have that session open" is the normal case, not the
   * exception. Turn it on to suppress exactly that.
   */
  silentWhenFocused: false,
  /**
   * Notification copy language: `zh`, `en`, or `auto` to follow the DSH UI
   * locale. Chinese by default and deliberately independent of the interface
   * language, so a toast reads the same on Windows and macOS whatever locale
   * the DSH window happens to run in.
   */
  language: DEFAULT_LANGUAGE,
  /**
   * Re-alert once when a wait has gone unanswered this long, in seconds. `0`
   * disables the reminder; the first notification is unaffected.
   */
  remindAfterSeconds: 0,
  /**
   * Daily range that suppresses notifications, as `HH:MM-HH:MM` in local time.
   * An empty string disables quiet hours. A range may wrap past midnight.
   */
  quietHours: '',
  /** Session ids (or id prefixes) that never notify. */
  mutedSessions: Object.freeze([]),
  /** Append how long the turn ran to a completion notification. */
  showDuration: true,
  /**
   * Raise an in-app banner when a desktop notification could not be raised at
   * all, so the alert is still visible inside DSH.
   *
   * This is a fallback, not a second channel: showing both would put two
   * popups on screen for one event.
   */
  inAppFallback: true,
  /**
   * Play a short chime when an alert is raised.
   *
   * This is the only channel that reaches a user who is not looking at DSH and
   * whose system notification the OS silently dropped, which is why it is on by
   * default.
   */
  sound: true,
})

/**
 * Read one bounded number, falling back to the default when unusable.
 * @param value - raw configured value.
 * @param fallback - value used when the setting is unusable.
 * @param min - inclusive lower bound.
 * @param max - inclusive upper bound.
 * @returns the clamped number.
 */
function bounded(value, fallback, min, max) {
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof parsed !== 'number' || !Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, parsed))
}

/**
 * Read one language tag, falling back to the default for anything unrecognized.
 * `auto` follows the Client's active UI locale; every other value must be one
 * of the shipped dictionaries.
 * @param value - raw configured value.
 * @param fallback - value used when the setting is unusable.
 * @returns the resolved language tag.
 */
function language(value, fallback) {
  if (typeof value !== 'string') return fallback
  const tag = value.trim().toLowerCase()
  if (tag === 'auto') return 'auto'
  return LANGUAGES.includes(tag) ? tag : fallback
}

/**
 * Read a daily `HH:MM-HH:MM` range, or the empty string when unusable.
 * @param value - raw configured value.
 * @returns the normalized range, or '' for "no quiet hours".
 */
function quietHours(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (text === '') return ''
  const match = /^(\d{1,2}):(\d{1,2})\s*-\s*(\d{1,2}):(\d{1,2})$/u.exec(text)
  if (match === null) return ''
  const [, fromHour, fromMinute, toHour, toMinute] = match
  const parse = (hour, minute) => {
    // A wall-clock time is 00:00-23:59. `24:00` is not a clock time: accepting
    // it here would make the Client read 1440 minutes and turn "24:00-07:30"
    // into a silent range of 00:00-07:30, the opposite of what was written.
    if (Number(hour) > 23 || Number(minute) > 59) return undefined
    return Number(hour) * 60 + Number(minute)
  }
  const from = parse(fromHour, fromMinute)
  const to = parse(toHour, toMinute)
  if (from === undefined || to === undefined) return ''
  return `${String(Math.floor(from / 60)).padStart(2, '0')}:${String(from % 60).padStart(2, '0')}`
    + `-${String(Math.floor(to / 60)).padStart(2, '0')}:${String(to % 60).padStart(2, '0')}`
}

/**
 * Read a list of session ids or id prefixes.
 * @param value - raw configured value, an array or a comma-separated string.
 * @returns the normalized entries.
 */
function mutedSessions(value) {
  const entries = typeof value === 'string'
    ? value.split(',')
    : Array.isArray(value) ? value : []
  const needed = []
  for (const entry of entries) {
    if (typeof entry !== 'string') continue
    const text = entry.trim()
    if (text !== '') needed.push(text)
  }
  return Object.freeze(needed)
}

/**
 * Read one boolean, accepting the YAML shapes a hand-edited patch produces.
 * @param value - raw configured value.
 * @param fallback - value used when the setting is unusable.
 * @returns the resolved boolean.
 */
function flag(value, fallback) {
  if (value === true || value === 'true') return true
  if (value === false || value === 'false') return false
  return fallback
}

/**
 * Normalize the row config into the exact shape the Client reads.
 * @param raw - the row's `config` value, possibly undefined.
 * @returns the resolved settings.
 */
export function resolveConfig(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  return {
    minSeconds: bounded(source.minSeconds, DEFAULTS.minSeconds, 0, 3600),
    lingerSeconds: bounded(source.lingerSeconds, DEFAULTS.lingerSeconds, 3, 600),
    silentOnFinish: flag(source.silentOnFinish, DEFAULTS.silentOnFinish),
    silentWhenFocused: flag(source.silentWhenFocused, DEFAULTS.silentWhenFocused),
    language: language(source.language, DEFAULTS.language),
    remindAfterSeconds: bounded(source.remindAfterSeconds, DEFAULTS.remindAfterSeconds, 0, 3600),
    quietHours: quietHours(source.quietHours),
    mutedSessions: mutedSessions(source.mutedSessions),
    showDuration: flag(source.showDuration, DEFAULTS.showDuration),
    inAppFallback: flag(source.inAppFallback, DEFAULTS.inAppFallback),
    sound: flag(source.sound, DEFAULTS.sound),
  }
}

/**
 * List the configured keys this bundle does not read, so a typo in the patch
 * surfaces instead of silently falling back to the defaults.
 * @param raw - the row's `config` value, possibly undefined.
 * @returns unknown key names, in config order.
 */
export function unknownKeys(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  return Object.keys(source).filter(key => !KNOWN_KEYS.includes(key))
}

/**
 * The result codec shared by the Host registration and the Client mount.
 * `src-json` carries plain JSON with no generated type symbol, so the endpoint
 * needs no entry in the bundle's `schemas` list.
 */
const RESULT_CODEC = Object.freeze({ mode: 'src-json' })

/** Remote descriptors the Client may mount. */
const DESCRIPTORS = Object.freeze([
  Object.freeze({
    id: `dsh-task-alerts/${NAMESPACE}/read`,
    service: NAMESPACE,
    namespace: NAMESPACE,
    method: 'read',
    invocation: Object.freeze({ kind: 'direct' }),
    result: RESULT_CODEC,
    parameters: Object.freeze([]),
  }),
])

/** The host-side service object the descriptor above calls into. */
class TaskAlertsSettings {
  /**
   * @param settings - already resolved settings.
   */
  constructor(settings) {
    this.settings = settings
  }

  /**
   * Answer the resolved settings.
   * @returns plain JSON settings.
   */
  read() {
    return this.settings
  }
}

/**
 * Give a plain provided object the `typertRemote` binding the Gateway's
 * dispatch requires before it will resolve a Remote method to this Service.
 * @param service - the service instance to bind.
 * @returns the same instance.
 */
export function bindRemote(service) {
  if (service.typertRemote !== undefined) return service
  Object.defineProperty(service, 'typertRemote', {
    value: Object.freeze({ service, serviceKey: NAMESPACE, namespace: NAMESPACE }),
    enumerable: false,
    configurable: false,
    writable: false,
  })
  return service
}

/**
 * Mount the plugin and publish its settings endpoint.
 * @param ctx - Host plugin context.
 * @param config - row config supplied by the loader.
 */
export function apply(ctx, config) {
  const unknown = unknownKeys(config)
  if (unknown.length > 0) {
    ctx.logger?.warn(
      'dsh-task-alerts: ignoring unknown config key(s) %s; expected %s',
      unknown.join(', '),
      KNOWN_KEYS.join(', '),
    )
  }
  const settings = resolveConfig(config)
  ctx.inject(['typert'], (ctx) => {
    ctx.provide(NAMESPACE, bindRemote(new TaskAlertsSettings(settings)))
    ctx.typert.register({
      package: name,
      face: 'host',
      schemas: [],
      model: { services: [], events: [], objects: [] },
      invocations: DESCRIPTORS,
    })
  })
}
