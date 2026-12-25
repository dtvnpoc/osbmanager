// Live check of the extension's OpenCode client and transcript logic against a real
// OpenCode server with a fake model gateway. Not part of `npm test` (needs the binary):
//   OPENCODE_BIN=/path/to/opencode node test/live-check.mjs
// Uses its own port, config and data directories; never touches another OpenCode.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { OpenCode } = require('../api.js')
const lib = require('../lib.js')

const BIN = process.env.OPENCODE_BIN
if (!BIN) throw new Error('Set OPENCODE_BIN to an OpenCode 2.6.x binary')
const PORT = Number(process.env.LIVE_PORT || 14397)

/* Fake OpenAI-compatible gateway. The last user message picks the script. */
const seenTools = new Set()
const gateway = createServer(async (req, res) => {
  let body = ''
  for await (const c of req) body += c
  if (req.url.endsWith('/models')) {
    res.setHeader('content-type', 'application/json')
    return res.end(JSON.stringify({ object: 'list', data: [{ id: 'm', object: 'model' }] }))
  }
  const request = JSON.parse(body || '{}')
  for (const t of request.tools ?? []) seenTools.add(t.function?.name)
  const messages = request.messages ?? []
  const last = messages.at(-1)
  const userText = JSON.stringify([...messages].reverse().find((m) => m.role === 'user')?.content ?? '')
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const chunk = (delta, finish = null) =>
    res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
  const read = (request.tools ?? []).find((t) => /^read$/i.test(t.function?.name ?? ''))
  const question = (request.tools ?? []).find((t) => t.function?.name === 'question')
  try {
    if (last?.role === 'tool') {
      for (const piece of ['Done ', 'reading.']) {
        chunk({ role: 'assistant', content: piece })
        await delay(20)
      }
      chunk({}, 'stop')
    } else if (userText.includes('read the secret') && read) {
      chunk({ role: 'assistant', content: 'Checking. ' })
      chunk({ tool_calls: [{ index: 0, id: 'call_s', type: 'function', function: { name: read.function.name, arguments: JSON.stringify({ path: 'secret.env' }) } }] })
      chunk({}, 'tool_calls')
    } else if (userText.includes('ask me') && question) {
      chunk({ role: 'assistant', content: 'One question. ' })
      const args = { questions: [{ question: 'Which color?', header: 'Color', options: [{ label: 'Red', description: 'warm' }, { label: 'Blue', description: 'cool' }] }] }
      chunk({ tool_calls: [{ index: 0, id: 'call_q', type: 'function', function: { name: question.function.name, arguments: JSON.stringify(args) } }] })
      chunk({}, 'tool_calls')
    } else if (userText.includes('go slow')) {
      for (let i = 0; i < 100 && !res.destroyed; i++) {
        chunk({ role: 'assistant', content: `tick ${i} ` })
        await delay(100)
      }
      chunk({}, 'stop')
    } else {
      for (const piece of ['It says ', '**hello**', '.']) {
        chunk({ role: 'assistant', content: piece })
        await delay(30)
      }
      chunk({}, 'stop')
    }
    res.write('data: [DONE]\n\n')
  } catch {
    // client went away (interrupt)
  }
  res.end()
})
await new Promise((r) => gateway.listen(0, '127.0.0.1', r))

const root = await mkdtemp(join(tmpdir(), 'osb-ext-live-'))
const home = join(root, 'home')
const project = join(home, 'project')
const config = join(home, 'config', 'opencode')
await mkdir(project, { recursive: true })
await mkdir(config, { recursive: true })
await writeFile(join(project, 'hello.txt'), 'hello world\n')
await writeFile(join(project, 'secret.env'), 'TOKEN=abc\n')
await writeFile(
  join(config, 'opencode.jsonc'),
  JSON.stringify({
    model: 'fake/m',
    providers: {
      fake: {
        name: 'Fake',
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: `http://127.0.0.1:${gateway.address().port}/v1`, apiKey: 'k' },
        models: { m: { name: 'M' }, n: { name: 'N' } },
      },
    },
  }),
)
const password = 'live-' + Date.now()
const proc = spawn(BIN, ['serve', '--hostname', '127.0.0.1', '--port', String(PORT)], {
  cwd: project,
  windowsHide: true,
  stdio: 'ignore',
  env: {
    ...process.env,
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_DATA_HOME: join(home, 'data'),
    XDG_STATE_HOME: join(home, 'state'),
    XDG_CACHE_HOME: join(home, 'cache'),
    OPENCODE_PASSWORD: password,
  },
})

const api = new OpenCode({ url: `http://127.0.0.1:${PORT}`, password, directory: project })
const events = []
const abort = new AbortController()
const step = (name) => console.log(`- ${name}`)

/** Waits until an event matching `ok` arrives after index `from`. */
async function waitEvent(ok, from, what, ms = 30_000) {
  for (let t = 0; t < ms; t += 50) {
    const hit = events.slice(from).find(ok)
    if (hit) return hit
    await delay(50)
  }
  throw new Error(`timed out waiting for ${what}; saw ${[...new Set(events.slice(from).map((e) => e.type))].join(' ')}`)
}

/** Sends a prompt and returns the live drafts plus the snapshot once the run ends. */
async function turn(sessionID, text, options, onEvent) {
  const from = events.length
  const known = new Set(lib.projectMessages(await api.messages(sessionID)).map((m) => m.id))
  const sent = await api.prompt(sessionID, text, options)
  const end = await waitEvent(
    (e) => e.data?.sessionID === sessionID && /^session\.execution\.(succeeded|failed|interrupted)$/.test(e.type),
    from,
    'end of run',
    onEvent ? 60_000 : 30_000,
  ).catch(async (error) => {
    if (onEvent) await onEvent()
    throw error
  })
  const mine = events.slice(from).filter((e) => e.data?.sessionID === sessionID)
  const { drafts } = lib.applyDraftEvents([], mine, known)
  await delay(300)
  const raw = await api.messages(sessionID)
  return { sent, end, drafts, raw, snapshot: lib.projectMessages(raw) }
}

try {
  for (let i = 0; i < 80; i++) {
    try {
      await api.request('GET', '/api/plugin')
      break
    } catch {
      await delay(500)
    }
  }
  let connected = false
  void api.stream(
    (event) => events.push(event),
    (s) => (connected = s === 'connected'),
    abort.signal,
  )
  for (let i = 0; i < 40 && !connected; i++) await delay(100)
  assert.ok(connected, 'event stream connected')
  step('event stream connected (no type filter)')

  const agents = await api.agents()
  assert.ok(agents.some((a) => a.id === 'build') && agents.some((a) => a.id === 'plan'), JSON.stringify(agents))
  assert.ok(!agents.some((a) => a.id === 'general' || a.id === 'explore'), 'subagents are left out')
  // The first snapshot may come before providers settle; the extension refetches on model.updated.
  let models = await api.models()
  for (let i = 0; i < 60 && !(models.models.some((m) => m.providerID === 'fake') && models.default); i++) {
    await delay(250)
    models = await api.models()
  }
  assert.ok(models.models.some((m) => m.providerID === 'fake' && m.id === 'm'))
  assert.deepEqual(models.default, { providerID: 'fake', id: 'm' })
  step(`agents ${agents.map((a) => a.id).join(',')}; ${models.models.length} models; default fake/m`)

  const session = await api.createSession('Live check')
  assert.match(session.id, /^ses_/)
  const listed = await api.sessions()
  assert.ok(listed.some((s) => s.id === session.id))
  step(`session ${session.id} created and listed`)

  // 1. A prompt with a real file attachment; live deltas must match the snapshot.
  const built = lib.buildPrompt('What does it say?', [{ path: 'hello.txt', file: true }])
  const files = built.mentions.map((m) => ({ uri: pathToFileURL(join(project, m.path)).href, name: m.path, mention: { start: m.start, end: m.end, text: m.text } }))
  const first = await turn(session.id, built.text, { files })
  assert.equal(first.end.type, 'session.execution.succeeded')
  const user = first.raw.find((m) => m.type === 'user')
  assert.equal(user.files?.[0]?.name, 'hello.txt', 'the attachment reached OpenCode')
  const live = lib.mergeDrafts(first.snapshot.filter((m) => m.role !== 'assistant'), first.drafts)
  const liveText = live.filter((m) => m.role === 'assistant').map((m) => m.text).join('|')
  const snapText = first.snapshot.filter((m) => m.role === 'assistant').map((m) => m.text).join('|')
  assert.equal(liveText, snapText)
  assert.equal(snapText, 'It says **hello**.')
  step(`turn 1: attachment ${user.files[0].name}; live text == snapshot (${JSON.stringify(snapText)})`)

  // 2. Agent and model switches show up in the selection the pickers read.
  await api.switchAgent(session.id, 'plan')
  await api.switchModel(session.id, { providerID: 'fake', id: 'n' })
  const selection = lib.sessionSelection(await api.messages(session.id))
  assert.deepEqual(selection, { agent: 'plan', model: { providerID: 'fake', id: 'n' } })
  await api.switchAgent(session.id, 'build')
  await api.switchModel(session.id, { providerID: 'fake', id: 'm' })
  step('agent/model switch: plan + fake/n seen, switched back')

  // 3. A permission request (build asks before reading *.env), answered once.
  let asked = null
  const from = events.length
  const second = turn(session.id, 'read the secret', undefined, async () => {
    console.log('permissions at timeout:', JSON.stringify(await api.permissions(session.id)))
  })
  asked = await waitEvent((e) => e.type === 'permission.asked' && e.data?.sessionID === session.id, from, 'permission.asked')
  const pending = await api.permissions(session.id)
  assert.equal(pending.length, 1)
  assert.equal(pending[0].action, 'read')
  await api.replyPermission(session.id, pending[0].id, 'once')
  const done = await second
  const tool = done.snapshot.flatMap((m) => m.tools || []).find((t) => t.name === 'read' && /secret/.test(t.subject))
  assert.ok(tool, 'read tool in the snapshot')
  assert.equal(tool.status, 'completed', JSON.stringify(tool))
  const liveTool = done.drafts.flatMap((d) => d.tools).find((t) => t.id === tool.id)
  assert.equal(liveTool?.name, 'read', 'live tool name from tool.input.started')
  assert.equal(liveTool?.status, 'completed')
  assert.equal((await api.permissions(session.id)).length, 0)
  step(`permission ${asked.data?.action ?? pending[0].action} ${pending[0].resources.join(',')} answered once; tool ${tool.status}`)

  // 4. A form from the question tool: projected, checked and answered like the webview does.
  const qFrom = events.length
  const third = turn(session.id, 'ask me')
  third.catch(() => {}) // awaited below
  await waitEvent((e) => e.type === 'form.created' && lib.eventSession(e) === session.id, qFrom, 'form.created')
  const forms = (await api.forms(session.id)).map(lib.projectForm)
  assert.equal(forms.length, 1)
  const form = forms[0]
  const choice = form.fields.find((f) => f.options?.some((o) => o.label === 'Blue'))
  assert.ok(choice, 'question became a choice field: ' + JSON.stringify(form.fields))
  const blue = choice.options.find((o) => o.label === 'Blue').value
  const answer = lib.checkFormAnswer(form, { [choice.key]: choice.type === 'multiselect' ? [blue] : blue })
  await api.replyForm(session.id, form.id, answer)
  const asked3 = await third
  assert.equal(asked3.end.type, 'session.execution.succeeded')
  const qTool = asked3.snapshot.flatMap((m) => m.tools || []).find((t) => t.name === 'question')
  assert.equal(qTool?.status, 'completed', JSON.stringify(qTool))
  assert.match(qTool.output, /Blue/)
  assert.equal((await api.forms(session.id)).length, 0)
  step(`form "${form.title}" ${choice.type} field answered ${JSON.stringify(answer)}; question tool completed`)

  // 5. Busy state, steering while running, then Stop.
  const before = events.length
  await api.prompt(session.id, 'go slow')
  await waitEvent((e) => e.type === 'session.text.delta' && e.data?.sessionID === session.id, before, 'first slow delta')
  assert.ok((await api.active()).has(session.id), 'session is active while running')
  const steer = await api.prompt(session.id, 'also this', { delivery: 'steer' })
  assert.equal(steer?.data?.delivery, 'steer')
  await api.interrupt(session.id)
  const stopped = await waitEvent(
    (e) => e.data?.sessionID === session.id && /^session\.execution\.(interrupted|succeeded|failed)$/.test(e.type),
    before,
    'interrupt',
  )
  assert.equal(stopped.type, 'session.execution.interrupted')
  for (let i = 0; i < 40 && (await api.active()).has(session.id); i++) await delay(100)
  assert.ok(!(await api.active()).has(session.id), 'idle after stop')
  step('busy -> steer accepted -> interrupted -> idle')

  const vcs = await api.vcsStatus().then((f) => `${f.length} changed`, (e) => `unavailable (${e.status ?? e.message})`)
  step(`vcs status: ${vcs}`)
  console.log(`tools offered to the model: ${[...seenTools].sort().join(', ')}`)
  console.log('PASS live check against', BIN)
} finally {
  abort.abort()
  proc.kill()
  gateway.close()
  await delay(500)
  await rm(root, { recursive: true, force: true }).catch(() => {})
}
