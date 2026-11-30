/**
 * Host-half checks: config resolution and the Remote descriptor contract.
 *
 * The descriptor shape is the part that used to break settings silently, so it
 * is asserted field by field rather than by "apply() did not throw".
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import { apply, bindRemote, DEFAULTS, name, resolveConfig, unknownKeys } from '../index.js'

/**
 * Mount the plugin against the smallest Host context it touches.
 * @param config - row config to hand the loader.
 * @returns the registered contribution and the provided service.
 */
function mount(config) {
  const registered = []
  const provided = []
  const warnings = []
  const ctx = {
    logger: { warn: (...args) => warnings.push(args) },
    inject: (_services, callback) => { callback(ctx) },
    provide: (key, value) => { provided.push({ key, value }); return () => {} },
    typert: { register: (contribution) => { registered.push(contribution); return () => {} } },
  }
  apply(ctx, config)
  return { registered, provided, warnings }
}

test('resolves the documented defaults', () => {
  assert.deepEqual(resolveConfig(undefined), {
    minSeconds: 8,
    lingerSeconds: 60,
    silentOnFinish: false,
    silentWhenFocused: false,
    language: 'zh',
    remindAfterSeconds: 0,
    quietHours: '',
    mutedSessions: [],
    showDuration: true,
    inAppFallback: true,
    sound: true,
  })
  assert.equal(DEFAULTS.minSeconds, 8)
})

test('clamps out-of-range and unusable values', () => {
  assert.equal(resolveConfig({ minSeconds: 99999 }).minSeconds, 3600)
  assert.equal(resolveConfig({ minSeconds: -5 }).minSeconds, 0)
  assert.equal(resolveConfig({ lingerSeconds: 1 }).lingerSeconds, 3)
  assert.equal(resolveConfig({ lingerSeconds: 9999 }).lingerSeconds, 600)
  assert.equal(resolveConfig({ minSeconds: 'not a number' }).minSeconds, DEFAULTS.minSeconds)
  assert.equal(resolveConfig({ minSeconds: Number.NaN }).minSeconds, DEFAULTS.minSeconds)
  assert.equal(resolveConfig({ minSeconds: Number.POSITIVE_INFINITY }).minSeconds, DEFAULTS.minSeconds)
})

test('accepts numeric strings from a hand-edited patch', () => {
  assert.equal(resolveConfig({ minSeconds: '30' }).minSeconds, 30)
  assert.equal(resolveConfig({ minSeconds: '  ' }).minSeconds, DEFAULTS.minSeconds)
})

test('reads booleans in both YAML and string form', () => {
  assert.equal(resolveConfig({ silentOnFinish: true }).silentOnFinish, true)
  assert.equal(resolveConfig({ silentOnFinish: 'true' }).silentOnFinish, true)
  assert.equal(resolveConfig({ silentOnFinish: false }).silentOnFinish, false)
  assert.equal(resolveConfig({ silentOnFinish: 'false' }).silentOnFinish, false)
  assert.equal(resolveConfig({ silentOnFinish: 'nonsense' }).silentOnFinish, DEFAULTS.silentOnFinish)
  assert.equal(resolveConfig({ silentWhenFocused: false }).silentWhenFocused, false)
  assert.equal(resolveConfig({ silentWhenFocused: true }).silentWhenFocused, true)
  // Off by default: staying quiet while you watch is the exception, not the rule.
  assert.equal(resolveConfig({}).silentWhenFocused, false)
})

test('resolves the notification language', () => {
  assert.equal(resolveConfig(undefined).language, 'zh', 'Chinese is the fixed default')
  assert.equal(resolveConfig({}).language, 'zh')
  assert.equal(resolveConfig({ language: 'zh' }).language, 'zh')
  assert.equal(resolveConfig({ language: 'en' }).language, 'en')
  assert.equal(resolveConfig({ language: 'auto' }).language, 'auto')
  assert.equal(resolveConfig({ language: ' AUTO ' }).language, 'auto')
  assert.equal(resolveConfig({ language: ' ZH ' }).language, 'zh')
  // A tag this bundle ships no copy for must not produce a half-translated toast,
  // and must not silently switch away from the documented default either.
  assert.equal(resolveConfig({ language: 'zh-CN' }).language, 'zh')
  assert.equal(resolveConfig({ language: 'fr' }).language, 'zh')
  assert.equal(resolveConfig({ language: 42 }).language, 'zh')
})

test('every shipped language has the same key set', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  // The two tables live in the plain script; read them out of its source text.
  const block = source.slice(source.indexOf('const messages = {'), source.indexOf('/** Pending-interaction kinds'))
  const keys = [...block.matchAll(/^ {8}(\w+): /gmu)]
    .map(m => m[1])
    // `zh`/`en` are the table names themselves, at the shallower indent.
    .filter(key => key !== 'zh' && key !== 'en')
  const counted = new Map()
  for (const key of keys) counted.set(key, (counted.get(key) ?? 0) + 1)
  for (const [key, seen] of counted) assert.equal(seen, 2, `copy key "${key}" must exist in zh and en`)
  assert.ok(counted.has('failed'), 'the failure copy must exist in both tables')
  assert.ok(counted.has('language') === false)
})

test('reports unknown keys instead of ignoring a typo', () => {
  assert.deepEqual(unknownKeys({ minSeconds: 3, minSecond: 9 }), ['minSecond'])
  assert.deepEqual(unknownKeys(undefined), [])
  const { warnings } = mount({ minSecond: 9 })
  assert.equal(warnings.length, 1)
  assert.match(String(warnings[0][0]), /unknown config key/)
})

test('registers exactly one complete Remote descriptor', () => {
  const { registered, provided } = mount({ minSeconds: 3, lingerSeconds: 5 })
  assert.equal(registered.length, 1)
  const contribution = registered[0]
  assert.equal(contribution.package, name)
  assert.equal(contribution.face, 'host')
  assert.equal(contribution.invocations.length, 1)

  const [descriptor] = contribution.invocations
  // Both fields are required by TypertRemoteContribution; omitting either makes
  // the Client's $mount reject, which is how settings silently stopped working.
  assert.equal(descriptor.service, 'taskAlerts')
  assert.equal(descriptor.namespace, 'taskAlerts')
  assert.equal(descriptor.method, 'read')
  assert.equal(descriptor.invocation.kind, 'direct')
  assert.deepEqual(descriptor.result, { mode: 'src-json' })
  assert.deepEqual(descriptor.parameters, [])
  // A `src-json` result needs no generated schema, so `schemas` may stay empty.
  assert.deepEqual(contribution.schemas, [])

  assert.equal(provided.length, 1)
  assert.equal(provided[0].key, 'taskAlerts')
  // Gateway dispatch refuses a Service without this binding, so `apply` must
  // install it rather than relying on the class to do so.
  const binding = provided[0].value.typertRemote
  assert.ok(binding !== undefined, 'apply must bind the provided Service for Gateway dispatch')
  assert.equal(binding.serviceKey, 'taskAlerts')
  assert.equal(binding.namespace, 'taskAlerts')
  assert.deepEqual(provided[0].value.read(), {
    minSeconds: 3,
    lingerSeconds: 5,
    silentOnFinish: false,
    silentWhenFocused: false,
    language: 'zh',
    remindAfterSeconds: 0,
    quietHours: '',
    mutedSessions: [],
    showDuration: true,
    inAppFallback: true,
    sound: true,
  })
})

test('binds the provided service for Gateway dispatch', () => {
  const service = { read: () => ({}) }
  const bound = bindRemote(service)
  assert.equal(bound, service)
  const binding = service.typertRemote
  assert.equal(binding.service, service)
  assert.equal(binding.serviceKey, 'taskAlerts')
  assert.equal(binding.namespace, 'taskAlerts')
  // Idempotent: a second pass must not redefine a non-configurable property.
  assert.equal(bindRemote(service), service)
})

test('mounts without a logger present', () => {
  const ctx = {
    inject: (_services, callback) => { callback(ctx) },
    provide: () => () => {},
    typert: { register: () => () => {} },
  }
  assert.doesNotThrow(() => apply(ctx, { minSecond: 1 }))
})

test('rejects invalid quiet-hours times instead of silently inverting them', () => {
  // 24:00 is not a wall-clock time; accepting it would make the Client read
  // from=1440 and turn "24:00-07:30" into 00:00-07:30.
  assert.equal(resolveConfig({ quietHours: '24:00-07:30' }).quietHours, '')
  assert.equal(resolveConfig({ quietHours: '23:60-07:00' }).quietHours, '')
  assert.equal(resolveConfig({ quietHours: '25:00-26:00' }).quietHours, '')
  assert.equal(resolveConfig({ quietHours: '23:00-07:30' }).quietHours, '23:00-07:30')
  assert.equal(resolveConfig({ quietHours: '7:5-9:0' }).quietHours, '07:05-09:00')
})
