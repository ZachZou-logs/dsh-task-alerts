/**
 * Package-contract checks.
 *
 * These used to live as inline `node -e` snippets in CI, which meant they only
 * ran there, needed a POSIX `/tmp`, and could drift from the code they guard.
 * Running them in the suite keeps one source of truth that works on every
 * platform with `npm test`.
 */
import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

// `new URL(...).pathname` yields `/C:/...` on Windows, which no fs call accepts.
const ROOT = fileURLToPath(new URL('..', import.meta.url))
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))

/**
 * Resolve one package-relative path.
 * @param relative - path inside the package.
 * @returns the absolute path.
 */
const at = (relative) => join(ROOT, relative)

/**
 * Whether a path exists.
 * @param relative - path inside the package.
 * @returns whether it is readable.
 */
async function exists(relative) {
  try {
    await access(at(relative))
    return true
  } catch {
    return false
  }
}

test('declares the bundle patch and client entry the Loader reads', () => {
  assert.equal(typeof manifest.dsh?.bundle?.patch, 'string')
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(typeof manifest.exports?.['./client'], 'string')
  assert.equal(manifest.type, 'module', 'index.js is an ES module')
})

test('exports the display metadata Plugin Manager reads without activating', () => {
  assert.equal(manifest.exports?.['./icon'], './icon.svg')
  assert.equal(manifest.exports?.['./locale/*.json'], './locale/*.json')
})

test('every exported and listed path exists', async () => {
  const paths = new Set()
  for (const target of Object.values(manifest.exports)) {
    if (target.includes('*')) {
      // `./locale/*.json` — verify the directory holds the locales we ship.
      for (const locale of ['en', 'zh']) paths.add(target.replace('*', locale).replace('./', ''))
      continue
    }
    paths.add(target.replace('./', ''))
  }
  for (const entry of manifest.files) {
    if (entry.includes('*')) continue
    paths.add(entry)
  }
  for (const path of paths) {
    assert.ok(await exists(path), `package references a missing path: ${path}`)
  }
})

test('ships the files a working install needs', () => {
  for (const required of ['index.js', 'client.js', 'cordis.patch.yml', 'icon.svg']) {
    assert.ok(manifest.files.includes(required), `files must include ${required}`)
  }
  assert.ok(!manifest.files.includes('test'), 'tests are development-only')
  assert.equal(manifest.dependencies, undefined, 'the plugin has no runtime dependencies')
})

test('the Client injects the packages that actually provide its services', () => {
  const inject = manifest.dsh?.client?.inject ?? []
  assert.equal(manifest.dsh?.client?.platform, 'web')
  // These are the providers of uiSession / sessions / remote / locale.
  for (const provider of [
    '@deepseek-ai/dsh-client-ui-session',
    '@deepseek-ai/dsh-api-session-controller',
    '@deepseek-ai/dsh-api-gateway',
    '@deepseek-ai/dsh-client-locale',
  ]) {
    assert.ok(inject.includes(provider), `dsh.client.inject must name ${provider}`)
  }
})

test('the row id in the patch matches the plugin name the Client mounts', async () => {
  const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patch, /^\s*-\s*insert:/mu, 'the patch inserts a row')
  assert.match(patch, /name:\s*'dsh-task-alerts'/u, 'the row names this package')
  assert.equal(manifest.name, 'dsh-task-alerts', 'index.js exports this exact name')
})

test('locale metadata is real copy, not template text', async () => {
  for (const locale of ['en', 'zh']) {
    const dict = JSON.parse(await readFile(new URL(`../locale/${locale}.json`, import.meta.url), 'utf8'))
    assert.equal(typeof dict.meta?.title, 'string')
    assert.ok(dict.meta.title.trim().length > 0, `${locale} title must not be empty`)
    assert.ok(dict.meta.description.trim().length > 20, `${locale} description must explain the capability`)
    assert.ok(await exists(dict.meta.detail), `${locale} detail document must exist`)
  }
})

test('the icon is an in-package SVG of valid size', async () => {
  const svg = await readFile(new URL('../icon.svg', import.meta.url), 'utf8')
  assert.ok(svg.trimStart().startsWith('<svg'), 'icon.svg must be SVG')
  assert.match(svg, /viewBox=/u, 'a scaling viewBox keeps the icon crisp in the panel')
  assert.ok(Buffer.byteLength(svg) < 256 * 1024, 'icons are capped at 256 KiB')
  // Only the SVG namespace may be an absolute URL; external references do not
  // resolve from an installed package.
  const urls = svg.match(/https?:\/\/[^"'\s)]+/gu) ?? []
  for (const url of urls) assert.equal(url, 'http://www.w3.org/2000/svg', `unexpected external reference ${url}`)
})

test('the Client fallbacks agree with the Host defaults', async () => {
  const { DEFAULTS } = await import('../index.js')
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  const start = source.indexOf('const FALLBACK = Object.freeze({')
  const block = source.slice(start, source.indexOf('})', start))
  // A Client default that drifts from the Host turns a failed settings read
  // into a silent behaviour change instead of a documented fallback.
  for (const [key, value] of Object.entries(DEFAULTS)) {
    assert.match(
      block,
      new RegExp(`${key}:\\s*(?:'[^']*'|true|false|\\d+|DEFAULT_LANGUAGE|\\[\\])`, 'u'),
      `client.js FALLBACK must declare ${key}`,
    )
    if (key === 'language') {
      assert.match(source, /const DEFAULT_LANGUAGE = 'zh'/u, 'the Client default language is Chinese')
      assert.equal(DEFAULTS.language, 'zh', 'the Host default language is Chinese')
    } else {
      // Arrays are configuration lists, compared for emptiness rather than text.
      if (Array.isArray(value)) {
        assert.match(block, new RegExp(`${key}:\\s*\\[\\]`), `${key} must default to an empty list`)
      } else {
        assert.match(block, new RegExp(`${key}:\\s*${String(value)}`), `${key} must equal the Host default`)
      }
    }
  }
})

test('the documented config keys are the ones the Host reads', async () => {
  const { DEFAULTS, unknownKeys } = await import('../index.js')
  // Every defaulted key must appear in the shipped patch, or the docs teach a
  // knob that does nothing.
  const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  for (const key of Object.keys(DEFAULTS)) {
    assert.match(patch, new RegExp(`\\b${key}:`, 'u'), `cordis.patch.yml must document ${key}`)
  }
  assert.deepEqual(unknownKeys(DEFAULTS), [], 'every default must be a recognised key')
})

test('the package exports ./package.json like every shipped client package', async () => {
  // The composer resolves `<pkg>/package.json` to read `dsh.client`, and its
  // fallback path does exactly that when the Loader has no internal resolver.
  // A missing subpath makes this package classify as "not a client row": the
  // browser half is silently never composed, and the plugin simply never runs.
  const shipped = await readFile(new URL('../package.json', import.meta.url), 'utf8')
  const exportsField = JSON.parse(shipped).exports
  assert.ok('./package.json' in exportsField, 'exports must expose ./package.json')
  assert.equal(exportsField['./package.json'], './package.json')
  assert.ok('./client' in exportsField, 'exports must expose the browser half')
})

test('the Client reports the version package.json declares', async () => {
  // The page tells you which build it loaded. Drift here would make that lie,
  // and "which version is actually running" has been the hardest question to
  // answer from the outside.
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  const declared = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version
  const constant = /const VERSION = '([^']+)'/u.exec(source)
  assert.ok(constant !== null, 'client.js must declare its VERSION')
  assert.equal(constant[1], declared, 'VERSION must equal package.json version')
})
