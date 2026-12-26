// @ts-check
'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')
const path = require('node:path')
const fs = require('node:fs')
const lib = require('../lib.js')

// Recorded from a real OpenCode 2.6.7 turn: text, a failed read tool call, then text.
const turn = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'oc267-turn.json'), 'utf8'))

test('parseJsonc keeps strings with comment and comma look-alikes', () => {
  const text = `{
    // line
    "url": "http://x//y", /* block */
    "odd": "a,}",
    "esc": "q\\"//",
    "list": [1, 2,],
  }`
  assert.deepEqual(lib.parseJsonc(text), { url: 'http://x//y', odd: 'a,}', esc: 'q"//', list: [1, 2] })
  assert.equal(lib.parseJsonc('{ broken', 'fallback'), 'fallback')
  assert.equal(lib.parseJsonc('', null), null)
})

test('renderMarkdown: inline code, emphasis, safe links, lists and escaping', () => {
  const html = lib.renderMarkdown(
    'Hi **bold** and `a*b*<c>` [ok](https://e.x) [bad](javascript:alert(1)) <script>x</script>\n\n- one\n- two\n\n1. first\n2. second',
  )
  assert.match(html, /<strong>bold<\/strong>/)
  assert.match(html, /<code>a\*b\*&lt;c&gt;<\/code>/, 'nothing formatted inside code')
  assert.match(html, /href="https:\/\/e\.x"/)
  assert.doesNotMatch(html, /javascript:/)
  assert.doesNotMatch(html, /<script>/)
  assert.equal((html.match(/<ul>/g) || []).length, 1, 'one list for consecutive items')
  assert.match(html, /<ul><li>one<\/li><li>two<\/li><\/ul>/)
  assert.match(html, /<ol><li>first<\/li><li>second<\/li><\/ol>/)
})

test('renderMarkdown: fenced code gets a copy button and stays escaped', () => {
  const html = lib.renderMarkdown('```js\nif (a < b) "x"\n```')
  assert.match(html, /<span>js<\/span>/)
  assert.match(html, /data-copy="if \(a &lt; b\) &quot;x&quot;"/)
  assert.match(html, /<pre><code>if \(a &lt; b\) &quot;x&quot;<\/code><\/pre>/)
})

test('SseParser joins chunks and skips non-JSON', () => {
  const events = []
  const parser = new lib.SseParser()
  parser.push('data: {"type":', (e) => events.push(e))
  parser.push('"a"}\n\ndata: nope\n\n: comment\ndata: {"type":"b"}\r\n\r\n', (e) => events.push(e))
  assert.deepEqual(
    events.map((e) => e.type),
    ['a', 'b'],
  )
})

test('projectMessages: real 2.6.7 messages, oldest first, with tool errors', () => {
  const messages = lib.projectMessages(turn.messages)
  assert.deepEqual(
    messages.map((m) => m.role),
    ['user', 'assistant', 'assistant'],
  )
  assert.equal(messages[0].text, 'read hello.txt')
  const first = messages[1]
  assert.equal(first.text, 'Let me look. ')
  assert.equal(first.tools.length, 1)
  assert.equal(first.tools[0].name, 'read')
  assert.equal(first.tools[0].status, 'error')
  assert.equal(first.tools[0].subject, 'hello.txt')
  assert.match(first.tools[0].error, /Invalid arguments/)
  assert.equal(first.model, 'fake/m')
  assert.equal(first.pending, false)
  assert.equal(messages[2].text, 'It says **hello**.')
})

test('projectMessages: backgrounded shell, running compaction, idle error, shell message', () => {
  const messages = lib.projectMessages([
    {
      id: 'a',
      time: { created: 1 },
      type: 'assistant',
      content: [
        {
          type: 'tool',
          id: 't',
          name: 'shell',
          state: {
            status: 'completed',
            input: { command: 'sleep 60' },
            content: [
              {
                type: 'text',
                text: 'Command moved to the background (shell ID: sh_abc)\nOutput is streaming to: /tmp/x\n\nYou will be notified when it ends.',
              },
            ],
            metadata: { status: 'running', shellID: 'sh_abc', pid: 3 },
          },
        },
      ],
    },
    { id: 'c', time: { created: 2 }, type: 'compaction', status: 'running', reason: 'auto' },
    { id: 'i', time: { created: 3 }, type: 'idle', outcome: 'failed', error: { message: 'Rate limited' } },
    { id: 's', time: { created: 4 }, type: 'shell', command: 'ls', status: 'exited', output: { output: 'a\n' } },
  ])
  const tool = messages[0].tools[0]
  assert.equal(tool.background, 'sh_abc')
  assert.equal(tool.output, 'Command moved to the background (shell ID: sh_abc)')
  assert.equal(tool.subject, 'sleep 60')
  assert.equal(messages[0].pending, true, 'no completed time yet')
  assert.equal(messages[1].text, 'Compacting the conversation…')
  assert.deepEqual([messages[2].role, messages[2].error, messages[2].text], ['note', true, 'Rate limited'])
  assert.equal(messages[3].text, '$ ls\na\n')
  // An idle error right after an assistant turn with the same error is shown once.
  const once = lib.projectMessages([
    { id: 'a', time: { created: 1 }, type: 'assistant', content: [], error: { message: 'Limit reached' }, time2: 0 },
    { id: 'i', time: { created: 2 }, type: 'idle', outcome: 'failed', error: { message: 'Limit reached' } },
  ])
  assert.equal(once.length, 1)
  assert.equal(once[0].error, 'Limit reached')
})

test('live deltas from a real turn rebuild what the snapshot later shows', () => {
  const { drafts, resync } = lib.applyDraftEvents([], turn.events, new Set())
  assert.equal(resync, false)
  const merged = lib.mergeDrafts([], drafts)
  assert.equal(merged.length, 2)
  assert.equal(merged[0].text, 'Let me look. ')
  assert.equal(merged[0].tools[0].name, 'read', 'name from session.tool.input.started')
  assert.equal(merged[0].tools[0].status, 'error')
  assert.equal(merged[0].tools[0].subject, 'hello.txt')
  assert.equal(merged[1].text, 'It says **hello**.')
})

test('drafts overlay a pending snapshot without duplicating text', () => {
  const snapshot = [{ id: 'm1', role: 'assistant', text: 'Hel', reasoning: '', tools: [], pending: true }]
  const delta = (d) => ({ type: 'session.text.delta', data: { assistantMessageID: 'm1', ordinal: 0, delta: d } })
  // The snapshot already had m1: the draft continues it (tail) and asks for one refetch.
  let { drafts, resync } = lib.applyDraftEvents([], [delta('lo')], new Set(['m1']))
  assert.equal(resync, true)
  assert.equal(lib.mergeDrafts(snapshot, drafts)[0].text, 'Hello')
  // After a refetch with the text so far, the tail starts over: no doubled text.
  const fresh = [{ ...snapshot[0], text: 'Hello' }]
  drafts = lib.rebaseDrafts(drafts, fresh)
  ;({ drafts } = lib.applyDraftEvents(drafts, [delta(' world')], new Set(['m1'])))
  assert.equal(lib.mergeDrafts(fresh, drafts)[0].text, 'Hello world')
  // The inputs are not changed.
  assert.equal(snapshot[0].text, 'Hel')
  // A finished message drops its draft.
  assert.deepEqual(lib.rebaseDrafts(drafts, [{ ...fresh[0], pending: false }]), [])
})

test('live background shell is detected from metadata', () => {
  const ev = (type, data) => ({ type, data: { assistantMessageID: 'm', id: 't', ...data } })
  const { drafts } = lib.applyDraftEvents(
    [],
    [
      ev('session.tool.input.started', { name: 'shell' }),
      ev('session.tool.called', { input: { command: 'sleep 9' } }),
      ev('session.tool.success', {
        content: [{ type: 'text', text: 'Command moved to the background (shell ID: sh_1)' }],
        metadata: { status: 'running', shellID: 'sh_1' },
      }),
    ],
    new Set(),
  )
  assert.equal(drafts[0].tools[0].background, 'sh_1')
  assert.equal(drafts[0].tools[0].status, 'completed')
})

test('buildPrompt: file mentions with exact offsets, selections fenced safely', () => {
  const { text, mentions } = lib.buildPrompt('Fix it', [
    { path: 'src/a.ts', file: true },
    { path: 'src/b.md', startLine: 3, endLine: 5, code: 'has ``` inside', language: 'markdown' },
  ])
  assert.equal(mentions.length, 1)
  assert.equal(text.slice(mentions[0].start, mentions[0].end), '@src/a.ts')
  assert.match(text, /src\/b\.md:3-5\n````markdown\nhas ``` inside\n````/)
  assert.ok(text.endsWith('\n\nFix it'))
  assert.deepEqual(lib.buildPrompt('plain', []), { text: 'plain', mentions: [] })
})

test('sessionSelection follows switches and assistant turns', () => {
  const sel = lib.sessionSelection([
    { type: 'agent-switched', agent: 'plan', time: { created: 3 } },
    { type: 'assistant', agent: 'build', model: { id: 'm', providerID: 'p' }, time: { created: 2 } },
    { type: 'model-switched', model: { id: 'n', providerID: 'q' }, time: { created: 4 } },
  ])
  assert.deepEqual(sel, { agent: 'plan', model: { providerID: 'q', id: 'n' } })
})

test('forms: projection, when-conditions and answer checks', () => {
  const form = lib.projectForm({
    id: 'f',
    title: 'Pick',
    fields: [
      { key: 'kind', type: 'string', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }], required: true },
      { key: 'why', type: 'string', required: true, when: [{ key: 'kind', op: 'eq', value: 'b' }] },
      { key: 'n', type: 'integer' },
      { key: 'tags', type: 'multiselect', options: [{ value: 'x', label: 'X' }] },
      { key: 'secret', type: 'string', hidden: true },
      { key: 'docs', type: 'external', url: 'https://e.x' },
    ],
  })
  assert.deepEqual(
    form.fields.map((f) => f.key),
    ['kind', 'why', 'n', 'tags', 'docs'],
  )
  assert.deepEqual(lib.checkFormAnswer(form, { kind: 'a', why: 'ignored', n: 2, tags: ['x'] }), { kind: 'a', n: 2, tags: ['x'] })
  assert.throws(() => lib.checkFormAnswer(form, { kind: 'b' }), /why is required/)
  assert.throws(() => lib.checkFormAnswer(form, { kind: 'c' }), /Invalid answer/)
  assert.throws(() => lib.checkFormAnswer(form, { kind: 'a', n: 1.5 }), /must be a number/)
  assert.throws(() => lib.checkFormAnswer(form, { kind: 'a', tags: ['y'] }), /Invalid answer/)
})

test('syncDecision covers first sync, local edits, server edits and conflicts', () => {
  const empty = { settings: {}, keybindings: [], extensions: [] }
  const mine = { settings: { 'editor.fontSize': 14 }, keybindings: [], extensions: ['a.b'] }
  const theirs = { settings: { 'editor.fontSize': 16 }, keybindings: [], extensions: [] }
  const key = lib.contentKey
  // Nothing shared yet.
  assert.equal(lib.syncDecision(mine, { ...empty, revision: 0 }, { revision: 0, key: '' }).action, 'push')
  assert.equal(lib.syncDecision(empty, { ...empty, revision: 0 }, { revision: 0, key: '' }).action, 'none')
  // A fresh VS Code takes the profile; a customised one keeps a backup first.
  assert.equal(lib.syncDecision(empty, { ...theirs, revision: 3 }, { revision: 0, key: '' }).action, 'pull')
  assert.equal(lib.syncDecision(mine, { ...theirs, revision: 3 }, { revision: 0, key: '' }).action, 'conflict')
  // Same revision: push only local edits.
  assert.equal(lib.syncDecision(mine, { ...theirs, revision: 3 }, { revision: 3, key: key(theirs) }).action, 'push')
  // Server moved on: pull, or conflict when this side changed too.
  assert.equal(lib.syncDecision(mine, { ...theirs, revision: 4 }, { revision: 3, key: key(mine) }).action, 'pull')
  assert.equal(lib.syncDecision(mine, { ...theirs, revision: 4 }, { revision: 3, key: key(empty) }).action, 'conflict')
  // Equal content in any order of keys and extension case.
  const same = lib.syncDecision(
    { settings: { b: 1, a: 2 }, keybindings: [], extensions: ['A.B'] },
    { settings: { a: 2, b: 1 }, keybindings: [], extensions: ['a.b'], revision: 7 },
    { revision: 1, key: '' },
  )
  assert.deepEqual(same, { action: 'none', adopt: 7 })
})

test('sync never shares this extension own settings', () => {
  assert.deepEqual(lib.syncableSettings({ 'osbOpencode.password': 'x', 'editor.tabSize': 2 }), { 'editor.tabSize': 2 })
  assert.deepEqual(lib.extensionChanges(['a.b', 'c.d'], ['A.B', 'e.f'], ['c.d']), { install: ['e.f'], uninstall: ['c.d'] })
})

test('config check hides secrets but keeps env/file references', () => {
  const out = /** @type {any} */ (
    lib.redactConfig({
      provider: { openai: { options: { apiKey: 'sk-1', baseURL: 'https://x' } } },
      mcp: { gh: { headers: { Authorization: 'Bearer t' }, environment: { TOKEN: '{env:GH}' } } },
      model: 'a/b',
      list: [{ password: 'p' }],
    })
  )
  assert.equal(out.provider.openai.options.apiKey, '•••• (hidden)')
  assert.equal(out.provider.openai.options.baseURL, 'https://x')
  assert.equal(out.mcp.gh.headers.Authorization, '•••• (hidden)')
  assert.equal(out.mcp.gh.environment.TOKEN, '{env:GH}')
  assert.equal(out.model, 'a/b')
  assert.equal(out.list[0].password, '•••• (hidden)')
  const health = lib.configHealth({
    configs: [{ type: 'document', path: '/a' }, { type: 'directory', path: '/b' }],
    plugins: [
      { id: 'x', state: { status: 'failed', error: 'boom' } },
      { id: 'y', state: { status: 'active' } },
      { id: 'core', source: { type: 'builtin' }, state: { status: 'failed', error: 'ignored' } },
    ],
    mcp: [{ name: 'gh', status: { status: 'needs_auth' } }],
  })
  assert.equal(health.summary, '1 config file, 2 plugins, 1 MCP server')
  assert.deepEqual(health.problems, ['Plugin x failed: boom', 'MCP gh: needs_auth'])
})

test('GUI plugin bundles are built from OpenCode plugin.gui answers', () => {
  const toml = 'id = "wakacode"\nname = "WakaCode GUI"\nversion = "0.1.0"\ncontract = "1.22"\nentry = "init.tsx"\ncapabilities = ["server-rpc"]\n# c\n[extra]\nid = "x"\n'
  assert.deepEqual(lib.parseSimpleToml(toml).capabilities, ['server-rpc'])
  assert.equal(lib.parseSimpleToml(toml).id, 'wakacode')
  const bundle = lib.guiBundle('wakacode', {
    revision: 'r1',
    directory: '/p/gui',
    files: [{ path: 'plugin.toml', content: toml }, { path: 'init.tsx', content: 'export default 1' }],
  })
  assert.equal(bundle.manifest.entry, 'init.tsx')
  assert.equal(bundle.manifest.name, 'WakaCode GUI')
  assert.equal(bundle.files.length, 2)
  assert.throws(() => lib.guiBundle('w', { files: [{ path: 'plugin.toml', content: toml }] }), /init.tsx is missing/)
  assert.throws(() => lib.guiBundle('w', { filesError: 'too big' }), /too big/)
  assert.throws(() => lib.guiBundle('w', { files: [{ path: 'plugin.toml', content: 'id = "Bad Id"' }] }), /Invalid plugin.toml/)
  const entries = lib.pluginEntries([
    { id: 'wakacode', source: { type: 'package', target: 'github:x/wakacode' }, features: { gui: true }, state: { status: 'active' } },
    { id: 'osbplugin', source: { type: 'package', target: 'x' }, features: {}, state: { status: 'active' } },
    { id: 'core', source: { type: 'builtin' }, features: {}, state: { status: 'active' } },
    { id: 'bad', source: { type: 'local', path: '/p' }, features: {}, state: { status: 'failed', error: 'e' } },
  ])
  assert.deepEqual(
    entries.map((/** @type {any} */ e) => [e.id, e.target, e.status, e.error]),
    [
      ['wakacode', 'github:x/wakacode', 'active', undefined],
      ['bad', '/p', 'failed', 'e'],
    ],
  )
})

test('snippets join the content key only when present', () => {
  const base = { settings: { a: 1 }, keybindings: [], extensions: ['x.y'] }
  assert.equal(lib.contentKey(base), lib.contentKey({ ...base, snippets: {} }), 'keys saved before snippets still match')
  assert.notEqual(lib.contentKey(base), lib.contentKey({ ...base, snippets: { 'rust.json': '{}' } }))
  assert.ok(lib.snippetFileOk('rust.json'))
  assert.ok(lib.snippetFileOk('my global.code-snippets'))
  for (const bad of ['../x.json', 'a/b.json', '.x.json', 'x.txt', '', 'x\\y.json']) assert.ok(!lib.snippetFileOk(bad), bad)
})
