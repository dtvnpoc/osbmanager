// Executed by Node in a one-shot, networkless container, never on the manager.
const fs = require('node:fs')
const { join, dirname } = require('node:path')
const { randomUUID, randomBytes } = require('node:crypto')

const [action, id] = process.argv.slice(1)
const root = '/storage'
const stat = (path) => fs.lstatSync(path, { throwIfNoEntry: false })
// The manager shows the reason after this prefix and replaces /storage with
// the host directory.
const REASON = 'osb-storage: '
const FIX_ROOT = `Fix it on the Docker host: sudo chown root:root ${root} && sudo chmod 0700 ${root}`

class StorageError extends Error {}

function check(ok, reason = `Unexpected file layout in ${root}`) {
  if (!ok) throw new StorageError(reason)
}

const mode = (info) => (info.mode & 0o777).toString(8).padStart(4, '0')

function owned(path) {
  const info = stat(path)
  const fix = path === root ? ` ${FIX_ROOT}` : ''
  check(info?.isDirectory(), `${path} is not a directory.${fix}`)
  check(info.uid === 0, `${path} must be owned by root, not uid ${info.uid}.${fix}`)
  check(
    !(info.mode & 0o022),
    `${path} must not be writable by group or others (mode ${mode(info)}).${fix}`,
  )
}

function marker(path, expected) {
  const info = stat(path)
  const ok = info?.isFile() && info.uid === 0 && info.nlink === 1 && info.size === expected.length
  check(ok && fs.readFileSync(path, 'utf8') === expected, `${path} is missing or was changed`)
}

// A new, empty directory made by a hosting panel or a permissive umask is
// often 0777. Nothing in it can have been planted yet, so tighten it instead
// of refusing. A non-empty one could hold entries from other host users and
// must be fixed by hand.
function prepareRoot() {
  const info = stat(root)
  if (!info?.isDirectory() || info.uid !== 0 || !(info.mode & 0o022)) return
  if (fs.readdirSync(root).length) return
  fs.chmodSync(root, 0o700)
  // Entries created before the chmod would remain, so look again.
  check(!fs.readdirSync(root).length, `${root} changed while it was being secured`)
}

// OpenCode's service config for one sandbox: a fixed port and its own
// password, so `opencode serve --service` and every CLI command in the
// sandbox agree on the server without writing to the read-only config.
// Mounted read-only over the shared config's placeholder.
const SERVICE_PORT = 4096
const SERVICE_FILE = 'service.json'

function serviceFile(dir) {
  const path = join(dir, SERVICE_FILE)
  const info = stat(path)
  if (info) {
    check(info.isFile() && info.uid === 0 && info.nlink === 1, `${path} was changed`)
    return
  }
  const password = randomBytes(32).toString('base64url')
  const body = JSON.stringify({ hostname: '127.0.0.1', port: SERVICE_PORT, password }, null, 2) + '\n'
  fs.writeFileSync(path, body, { flag: 'wx', mode: 0o600 })
}

function workspace() {
  check(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))
  const dir = join(root, id)
  const file = join(dir, '.osb-sandbox')
  if (action === 'service') {
    // Sandboxes from before the service file get one on Update.
    owned(dir)
    marker(file, id)
    serviceFile(dir)
    return
  }
  if (action === 'remove') {
    if (!stat(dir)) return
    owned(dir)
    marker(file, id)
    // Only the two worker-owned trees are disposable. Never follow links.
    for (const key of ['workspace', 'data'])
      fs.rmSync(join(dir, key), { recursive: true, force: true })
    const service = join(dir, SERVICE_FILE)
    const info = stat(service)
    if (info) {
      check(info.isFile() && info.nlink === 1)
      fs.unlinkSync(service)
    }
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
    serviceFile(dir)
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
  // The mount point for each sandbox's own service.json (see serviceFile):
  // a read-only directory cannot get a new mount point when a container starts.
  // A synced service.json (a computer's own password) never belongs here.
  files.set(SERVICE_FILE, Buffer.from('{}\n'))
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

try {
  prepareRoot()
  owned(root)
  if (action === 'publish') publish()
  else if (action === 'clear') clear()
  else workspace()
} catch (error) {
  const reason = error instanceof StorageError ? error.message : `${error.code ?? 'Error'}: ${error.message}`
  process.stderr.write(`${REASON}${reason.replace(/\s+/g, ' ')}\n`)
  process.exitCode = 1
}
