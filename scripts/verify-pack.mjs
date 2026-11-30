/**
 * Verify the published package contents.
 *
 * `npm pack` output is read through Node rather than a shell redirect, so the
 * same command works in PowerShell, cmd, and a POSIX shell.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

// `npm_config_cache` keeps the check from depending on a writable home cache,
// which is the usual reason this fails inside a locked-down container.
const output = execFileSync('npm', ['pack', '--dry-run', '--json'], {
  cwd: root,
  encoding: 'utf8',
  // npm writes progress to stderr; only the JSON on stdout is parsed.
  stdio: ['ignore', 'pipe', 'inherit'],
})

const [pack] = JSON.parse(output)
const files = pack.files.map(file => file.path)

const REQUIRED = [
  'index.js',
  'client.js',
  'cordis.patch.yml',
  'icon.svg',
  'README.md',
  'README.en.md',
  'CHANGELOG.md',
  'LICENSE',
  'locale/en.json',
  'locale/zh.json',
  'docs/DETAIL.md',
  'docs/DETAIL.en.md',
]
for (const required of REQUIRED) {
  assert.ok(files.includes(required), `the published package is missing ${required}`)
}
assert.ok(!files.some(file => file.startsWith('test/')), 'tests must not be published')
assert.ok(!files.some(file => file.startsWith('scripts/')), 'scripts must not be published')

console.log(`packed ${String(files.length)} files: ${files.join(', ')}`)
