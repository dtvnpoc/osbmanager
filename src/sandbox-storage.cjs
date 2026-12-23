// Executed by Node in a one-shot, networkless container, never on the manager.
const fs = require('node:fs')
const { join, dirname } = require('node:path')
const { randomUUID } = require('node:crypto')

const [action, id] = process.argv.slice(1)
const root = '/storage'
const stat = (path) => fs.lstatSync(path, { throwIfNoEntry: false })

function check(ok) {
  if (!ok) throw Error('Unexpected sandbox storage layout')
}

function owned(path) {
  const info = stat(path)
  check(info?.isDirectory() && info.uid === 0 && !(info.mode & 0o022))
}

function marker(path, expected) {
  const info = stat(path)
  check(info?.isFile() && info.uid === 0 && info.nlink === 1 && info.size === expected.length)
  check(fs.readFileSync(path, 'utf8') === expected)
}

function workspace() {
  check(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))
  const dir = join(root, id)
  const file = join(dir, '.osb-sandbox')
  if (action === 'remove') {
    if (!stat(dir)) return
    owned(dir)
    marker(file, id)
    // Only the two worker-owned trees are disposable. Never follow links.
    for (const key of ['workspace', 'data'])
      fs.rmSync(join(dir, key), { recursive: true, force: true })
    check(fs.readdirSync(dir).length === 1)
    fs.unlinkSync(file)
    fs.rmdirSync(dir)
    return
  }
  check(action === 'create')
  fs.mkdirSync(dir, { mode: 0o700 })
  try {
    fs.writeFileSync(file, id, { flag: 'wx', mode: 0o600 })
    for (const key of ['workspace', 'data']) {
      const child = join(dir, key)
      fs.mkdirSync(child, { mode: 0o700 })
    }
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true })
    throw error
  }
}

function bridge(bytes) {
  const doc = JSON.parse(bytes.toString('utf8'))
  check(doc && typeof doc === 'object' && !Array.isArray(doc))
  const plugins = doc.plugins ?? []
  check(Array.isArray(plugins))
  const next = plugins.filter((item) => {
    const name = typeof item === 'string' ? item : Array.isArray(item) ? item[0] : item?.package
    return !/(?:^|[\\/:])osbplugin(?:[@#\\/]|$)/i.test(String(name ?? ''))
  })
  // The manager origin and the per-worker token come from the worker environment.
  next.push({ package: '/opt/osbplugin', options: { sync: true } })
  doc.plugins = next
  return Buffer.from(JSON.stringify(doc, null, 2) + '\n')
}

const CONFIG = join(root, 'config')
const CONFIG_MARKER = join(root, '.osb-config')

/** Deletes files under `parent` that are not in `keep`, then empty folders. */
function prune(parent, prefix, keep) {
  for (const name of fs.readdirSync(parent)) {
    const path = join(parent, name)
    const info = stat(path)
    if (info.isDirectory()) {
      owned(path)
      prune(path, `${prefix}${name}/`, keep)
      if (!fs.readdirSync(path).length) fs.rmdirSync(path)
    } else {
      check(info.isFile() && info.nlink === 1 && info.uid === 0)
      if (!keep.has(prefix + name)) fs.unlinkSync(path)
    }
  }
}

// Keep the bind-mounted directory inode stable. Stage files outside the
// workers' view, then rename into place. Never write through existing links.
function publish() {
  const dir = CONFIG
  if (!stat(dir)) {
    fs.mkdirSync(dir, { mode: 0o755 })
    fs.writeFileSync(CONFIG_MARKER, 'osb-config-v1', { flag: 'wx', mode: 0o600 })
  }
  owned(dir)
  marker(CONFIG_MARKER, 'osb-config-v1')
  const files = new Map()
  for (const [index, path] of JSON.parse(fs.readFileSync('/tmp/paths.json', 'utf8')).entries()) {
    check(path.split('/').every((p) => p && p !== '.' && p !== '..'))
    let bytes = fs.readFileSync(`/tmp/blob-${index}`)
    check(!/^opencode\.jsonc$/i.test(path))
    if (/^opencode\.json$/i.test(path)) {
      check(path === 'opencode.json' && !files.has(path))
      bytes = bridge(bytes)
    }
    files.set(path, bytes)
  }
  if (!files.has('opencode.json')) files.set('opencode.json', bridge(Buffer.from('{}')))
  prune(dir, '', files)
  for (const [path, bytes] of files) {
    const dest = join(dir, path)
    if (stat(dest) && fs.readFileSync(dest).equals(bytes)) continue
    fs.mkdirSync(dirname(dest), { recursive: true, mode: 0o755 })
    const tmp = join(root, `.osb-${randomUUID()}`)
    try {
      fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o644 })
      fs.renameSync(tmp, dest)
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  }
}

// After the last sandbox is deleted. The next sandbox publishes it again.
function clear() {
  if (!stat(CONFIG)) return
  owned(CONFIG)
  marker(CONFIG_MARKER, 'osb-config-v1')
  prune(CONFIG, '', new Set())
  fs.rmdirSync(CONFIG)
  fs.unlinkSync(CONFIG_MARKER)
}

owned(root)
if (action === 'publish') publish()
else if (action === 'clear') clear()
else workspace()
