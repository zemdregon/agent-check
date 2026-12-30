// Do Claude Code, Codex and OpenCode behave the same on macOS, Windows and Linux?
// The model is a small stand-in on this computer that follows a script. No account, no key, no cost.
//   node systems.mjs check        checks the stand-in. No agent is started.
//   node systems.mjs connect      one plain answer from each agent
//   node systems.mjs real         all cases, writes results-<system>.json
// Programs come from node_modules, or from CLAUDE_BIN, CODEX_BIN, OPENCODE_BIN and CLAUDE_SDK.
import {spawn} from 'node:child_process'
import {createServer} from 'node:http'
import {createInterface} from 'node:readline'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
const HERE = import.meta.dirname, WIN = process.platform === 'win32', sleep = ms => new Promise(r => setTimeout(r, ms))
const within = (p, ms, why = 'timed out') => Promise.race([p, sleep(ms).then(() => { throw Error(why) })])

// ---- the stand-in model. The prompt holds DO:[["sh","command"],["write","path","text"]], one step at a time ----
const plan = text => { const m = /DO:(\[\[.*?\]\])END/s.exec(text); return m ? JSON.parse(m[1]) : [] }
const flat = c => typeof c === 'string' ? c : (c || []).map(x => x.text || '').join('\n')
export function next(kind, p, ask, ps) {
  let steps, done
  if (kind === 'chat') { const at = p.messages.findLastIndex(m => m.role === 'user' && flat(m.content).includes('DO:')); steps = at < 0 ? [] : plan(flat(p.messages[at].content)); done = p.messages.slice(at + 1).filter(m => m.role === 'tool').length }
  if (kind === 'claude') { const at = p.messages.findLastIndex(m => m.role === 'user' && flat(m.content).includes('DO:')); steps = at < 0 ? [] : plan(flat(p.messages[at].content)); done = p.messages.slice(at + 1).filter(m => Array.isArray(m.content) && m.content.some(c => c.type === 'tool_result')).length }
  if (kind === 'codex') { const at = p.input.findLastIndex(m => m.role === 'user' && flat(m.content).includes('DO:')); steps = at < 0 ? [] : plan(flat(p.input[at].content)); done = p.input.slice(at + 1).filter(m => /_output$/.test(m.type)).length }
  const s = steps[done]; if (!s || !p.tools?.length) return null
  const names = p.tools.map(t => t.function?.name || t.name).filter(Boolean), has = n => names.includes(n)
  if (kind === 'chat') return s[0] === 'sh' ? ['shell', {command: s[1]}] : ['write', {path: s[1], content: s[2]}]
  if (kind === 'claude') return s[0] === 'sh' ? [has('Bash') && !(ps && has('PowerShell')) ? 'Bash' : 'PowerShell', {command: s[1], description: 'Run the step'}] : ['Write', {file_path: s[1], content: s[2]}]
  const more = ask ? {sandbox_permissions: 'require_escalated', justification: 'The step needs it'} : {}
  const patch = `*** Begin Patch\n*** Add File: ${s[1]}\n+${s[2]}\n*** End Patch`
  if (s[0] === 'write' && has('apply_patch')) return ['apply_patch', patch + '\n', 'custom']
  // A model that Codex does not know gets no patch tool. Codex also accepts the patch as a command.
  if (s[0] === 'write') return ['exec_command', {cmd: `apply_patch <<'EOF'\n${patch}\nEOF`}]
  return has('exec_command') ? ['exec_command', {cmd: s[1], ...more}] : has('shell_command') ? ['shell_command', {command: s[1], ...more}] : ['shell', {command: WIN ? ['cmd', '/c', s[1]] : ['sh', '-c', s[1]], ...more}]
}
// what the last command or file change said, to find out why something failed
const lastOut = (kind, p) => { const m = (p.messages || p.input).findLast(m => kind === 'chat' ? m.role === 'tool' : kind === 'claude' ? Array.isArray(m.content) && m.content.some(c => c.type === 'tool_result') : /_output$/.test(m.type)); if (!m) return ''; const c = kind === 'chat' ? m.content : kind === 'claude' ? m.content.find(c => c.type === 'tool_result').content : m.output; return (typeof c === 'string' ? c : JSON.stringify(c)).slice(0, 400) }
export async function model() {
  const heard = {tools: {}, bad: [], out: {}, used: {}}; let n = 0
  const s = createServer(async (q, r) => {
    let b = ''; for await (const c of q) b += c
    const path = q.url.split('?')[0], send = (type, d) => r.write(`event: ${type}\ndata: ${JSON.stringify({type, ...d})}\n\n`), id = 'x' + ++n
    if (q.method === 'GET' || !b) { r.writeHead(200, {'content-type': 'application/json'}); return r.end('{"data":[],"models":[]}') }
    const p = JSON.parse(b), kind = path.endsWith('/chat/completions') ? 'chat' : path.endsWith('/responses') ? 'codex' : path.endsWith('/messages') ? 'claude' : ''
    if (!kind) { heard.bad.push(path); r.writeHead(404, {'content-type': 'application/json'}); return r.end('{"error":{"message":"not here"}}') }
    if (p.tools?.length) heard.tools[kind] = p.tools.map(t => t.function?.name || t.name || t.type)
    const ps = path.startsWith('/ps/'), t = next(kind, p, /ASK-FIRST/.test(b), ps); heard.out[ps ? 'claude-ps' : kind] = lastOut(kind, p) || heard.out[ps ? 'claude-ps' : kind]; if (t && kind === 'claude') heard.used[ps ? 'claude-ps' : 'claude'] = t[0]; r.writeHead(200, {'content-type': 'text/event-stream'})
    if (kind === 'chat') {
      const out = (delta, finish_reason = null, usage) => r.write('data: ' + JSON.stringify({id, object: 'chat.completion.chunk', created: 1, model: p.model, choices: usage ? [] : [{index: 0, delta, finish_reason}], ...(usage ? {usage} : {})}) + '\n\n')
      if (t) { out({role: 'assistant', tool_calls: [{index: 0, id: 'call_' + id, type: 'function', function: {name: t[0], arguments: JSON.stringify(t[1])}}]}); out({}, 'tool_calls') } else { out({role: 'assistant', content: 'FINISHED'}); out({}, 'stop') }
      out({}, null, {prompt_tokens: 10, completion_tokens: 5, total_tokens: 15}); return r.end('data: [DONE]\n\n')
    }
    if (kind === 'claude') {
      send('message_start', {message: {id: 'msg_' + id, type: 'message', role: 'assistant', model: p.model, content: [], stop_reason: null, stop_sequence: null, usage: {input_tokens: 10, output_tokens: 1}}})
      send('content_block_start', {index: 0, content_block: t ? {type: 'tool_use', id: 'toolu_' + id, name: t[0], input: {}} : {type: 'text', text: ''}})
      send('content_block_delta', {index: 0, delta: t ? {type: 'input_json_delta', partial_json: JSON.stringify(t[1])} : {type: 'text_delta', text: 'FINISHED'}})
      send('content_block_stop', {index: 0}); send('message_delta', {delta: {stop_reason: t ? 'tool_use' : 'end_turn', stop_sequence: null}, usage: {output_tokens: 5}}); send('message_stop', {}); return r.end()
    }
    const item = !t ? {type: 'message', id: 'msg_' + id, role: 'assistant', status: 'completed', content: [{type: 'output_text', text: 'FINISHED', annotations: []}]} : t[2] ? {type: 'custom_tool_call', id: 'ct_' + id, call_id: 'call_' + id, name: t[0], input: t[1], status: 'completed'} : {type: 'function_call', id: 'fc_' + id, call_id: 'call_' + id, name: t[0], arguments: JSON.stringify(t[1]), status: 'completed'}
    send('response.created', {response: {id: 'resp_' + id, status: 'in_progress', output: []}}); send('response.output_item.added', {output_index: 0, item}); send('response.output_item.done', {output_index: 0, item})
    send('response.completed', {response: {id: 'resp_' + id, status: 'completed', output: [item], usage: {input_tokens: 10, input_tokens_details: {cached_tokens: 0}, output_tokens: 5, output_tokens_details: {reasoning_tokens: 0}, total_tokens: 15}}}); r.end()
  })
  await new Promise(d => s.listen(0, '127.0.0.1', d)); s.unref()
  return {url: `http://127.0.0.1:${s.address().port}`, heard}
}

// ---- the three agents, each with an empty home of its own. run() gives {asks, end}; answer() says yes or no ----
function find(name) {
  const want = WIN ? name + '.exe' : name, dirs = [join(HERE, 'node_modules')]
  while (dirs.length) { const d = dirs.shift(); for (const e of existsSync(d) ? readdirSync(d, {withFileTypes: true}) : []) { const f = join(d, e.name); if (e.isDirectory()) dirs.push(f); else if (e.name === want && statSync(f).size > 1e6) return f } }
  throw Error('no program ' + want)
}
const clean = extra => ({...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|CODEX|AI_AGENT|ANTHROPIC|OPENAI|OPENCODE|GITHUB|ACTIONS|RUNNER)/.test(k))), ...extra})
const agents = {
  async claude(m, home, kind) {
    const {query} = await import(process.env.CLAUDE_SDK ? pathToFileURL(process.env.CLAUDE_SDK) : '@anthropic-ai/claude-agent-sdk')
    const env = clean({ANTHROPIC_BASE_URL: m.url + (kind === 'ps' ? '/ps' : ''), ...(kind === 'ps' ? {CLAUDE_CODE_USE_POWERSHELL_TOOL: '1'} : {}), ANTHROPIC_API_KEY: 'stand-in', CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1'})
    return {async run({cwd, prompt, mode, answer, onChild}) {
      const asks = [], text = []; let sandbox = mode === 'sandbox', result
      const q = query({prompt, options: {cwd, model: 'claude-sonnet-5-6', permissionMode: mode === 'full' ? 'bypassPermissions' : 'default', ...(mode === 'full' ? {allowDangerouslySkipPermissions: true} : {}), settingSources: [], settingsDelivery: 'initialize', strictMcpConfig: true, mcpServers: {}, persistSession: false, maxTurns: 6, env,
        ...(sandbox ? {sandbox: {enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false}} : {}), ...(process.env.CLAUDE_BIN ? {pathToClaudeCodeExecutable: process.env.CLAUDE_BIN} : {}), stderr: d => text.push(d),
        spawnClaudeCodeProcess: o => { const c = spawn(o.command, o.args, {cwd: o.cwd, env: o.env, signal: o.signal, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true}); c.stderr.on('data', d => text.push(String(d))); onChild?.(c); return c },
        canUseTool: async (tool, input) => { asks.push(tool); return await answer() ? {behavior: 'allow', updatedInput: input} : {behavior: 'deny', message: 'The user said no in the app.'} }}})
      for await (const x of q) if (x.type === 'result') result = x
      return {asks, end: result?.subtype, note: text.join('').slice(-300)}
    }, stop() {}}
  },
  async codex(m, home, kind) {
    writeFileSync(join(home, 'config.toml'), `model = "stand-in"\nmodel_provider = "local"\n[model_providers.local]\nname = "local"\nbase_url = "${m.url}/v1"\nwire_api = "responses"\n[features]\napps = false\nplugins = false\n${kind ? `[windows]\nsandbox = "${kind}"\n` : ''}`)
    const child = spawn(process.env.CODEX_BIN || find('codex'), ['app-server'], {stdio: ['pipe', 'pipe', 'pipe'], env: clean({CODEX_HOME: home}), windowsHide: true}), calls = new Map(), threads = new Map(); let seq = 0, log = '', setup
    child.stderr.on('data', d => log += d); child.stdin.on('error', () => {})
    const write = x => child.stdin.write(JSON.stringify(x) + '\n'), call = (method, params) => within(new Promise((ok, no) => { calls.set(++seq, {ok, no}); write({id: seq, method, params}) }), 30000, method + ' got no answer')
    createInterface({input: child.stdout}).on('line', async l => { const x = JSON.parse(l); if (x.id !== undefined && !x.method) { const c = calls.get(x.id); return x.error ? c?.no(Error(x.error.message)) : c?.ok(x.result) }
      if (x.method === 'windowsSandbox/setupCompleted') setup?.(x.params); const t = threads.get(x.params?.threadId); if (x.id !== undefined) { const r = await t?.request(x.method); return write(r ? {id: x.id, result: r} : {id: x.id, error: {code: -32601, message: 'no answer'}}) } t?.event(x.method, x.params) })
    await call('initialize', {clientInfo: {name: 'agent_check', title: 'Agent check', version: '0.0.1'}, capabilities: {experimentalApi: true}}); write({method: 'initialized'})
    let made; if (kind === 'elevated' || kind === 'unelevated') { const done = new Promise(ok => setup = ok); made = await call('windowsSandbox/setupStart', {mode: kind}).then(() => within(done, 90000, 'setup got no end')).catch(e => ({error: e.message})) }
    const ready = WIN ? await call('windowsSandbox/readiness', {}).catch(e => ({status: e.message})) : null
    return {child, note: ready && 'Windows sandbox: ' + JSON.stringify(ready) + (made ? ' setup: ' + JSON.stringify(made) : ''), async run({cwd, prompt, mode, answer, onChild}) {
      onChild?.(child); const asks = [], notes = []
      const t = await call('thread/start', {cwd, ephemeral: true, approvalPolicy: mode === 'full' || mode === 'sandbox' ? 'never' : 'on-request', approvalsReviewer: 'user', sandbox: mode === 'full' ? 'danger-full-access' : mode === 'sandbox' ? 'workspace-write' : 'read-only'})
      const end = new Promise(ok => threads.set(t.thread.id, {async request(method) { asks.push(method); return {decision: await answer() ? 'accept' : 'decline'} }, event(method, p) { if (/error|warning/i.test(method)) notes.push(JSON.stringify(p).slice(0, 200)); if (method === 'turn/completed') ok(p.turn.status + (p.turn.error ? ': ' + p.turn.error.message : '')) }}))
      await call('turn/start', {threadId: t.thread.id, input: [{type: 'text', text: (mode === 'ask' ? 'ASK-FIRST ' : '') + prompt, text_elements: []}]})
      return {asks, end: await end, note: notes.join(' ') || log.slice(-200)}
    }, stop() { child.kill() }}
  },
  async opencode(m, home) {
    mkdirSync(join(home, '.config/opencode'), {recursive: true})
    writeFileSync(join(home, '.config/opencode/opencode.json'), JSON.stringify({model: 'local/script', providers: {local: {name: 'Local', package: '@opencode/ai/providers/openai-compatible', settings: {baseURL: m.url + '/v1', apiKey: 'none'}, models: {script: {name: 'Script'}}}}}))
    const env = clean({HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.data'), XDG_STATE_HOME: join(home, '.state'), XDG_CACHE_HOME: join(home, '.cache'), OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_MODELS_FETCH: '1'})
    const child = spawn(process.env.OPENCODE_BIN || find('opencode'), ['serve', '--hostname', '127.0.0.1', '--port', '0'], {cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true}); let log = ''; for (const s of [child.stdout, child.stderr]) s.on('data', d => log += d)
    for (let i = 0; i < 400 && !/server password \S+/.test(log); i++) await sleep(100)
    const url = /listening on (\S+)/.exec(log)?.[1]; if (!url) { child.kill(); throw Error('did not start: ' + log.slice(-300)) }
    const headers = {authorization: 'Basic ' + Buffer.from('opencode:' + /server password (\S+)/.exec(log)[1]).toString('base64'), 'content-type': 'application/json'}
    const call = async (method, path, body) => { const r = await fetch(url + path, {method, headers, ...(body ? {body: JSON.stringify(body)} : {})}), t = await r.text(); if (!r.ok) throw Error(`${method} ${path} ${r.status} ${t.slice(0, 200)}`); const v = t ? JSON.parse(t) : null; return v?.data ?? v }
    const heard = new Set(), events = await fetch(url + '/api/event', {headers})
    ;(async () => { let buf = ''; for await (const part of events.body.pipeThrough(new TextDecoderStream())) { buf += part; for (let i; (i = buf.search(/\r?\n\r?\n/)) >= 0; buf = buf.slice(i).replace(/^\r?\n\r?\n/, '')) { const l = buf.slice(0, i).split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5)).join(''); if (l) for (const f of heard) f(JSON.parse(l)) } } })().catch(() => {})
    const rule = (action, effect) => ({action, resource: '*', effect})
    return {child, async run({cwd, prompt, mode, answer, onChild}) {
      onChild?.(child); const asks = [], notes = [], {id} = await call('POST', '/api/session', {location: {directory: cwd}, model: {providerID: 'local', id: 'script'}, permissions: mode === 'full' ? [rule('*', 'allow')] : [rule('*', 'ask'), ...['read', 'glob', 'grep'].map(a => rule(a, 'allow'))]})
      const end = new Promise(ok => heard.add(async x => { const d = x.data || {}; if (d.sessionID !== id) return; if (x.type === 'permission.asked') { asks.push(d.action); const yes = await answer(); await call('POST', `/api/session/${id}/permission/${d.id}/reply`, yes ? {decision: 'once'} : {decision: 'reject', message: 'The user said no in the app.'}).catch(e => notes.push(e.message)) } if (/^session\.execution\.(succeeded|failed|interrupted)$/.test(x.type)) ok(x.type.split('.').at(-1)) }))
      await call('POST', `/api/session/${id}/prompt`, {text: prompt}); return {asks, end: await end, note: notes.join(' ')}
    }, stop() { child.kill() }}
  }}

// ---- the cases. Each one returns what happened, and what it should be ----
const BASE = join(homedir(), '.agent-check')
function room(name = 'work') {
  mkdirSync(BASE, {recursive: true}); const top = realpathSync(mkdtempSync(join(BASE, 'r-'))), cwd = join(top, name), out = join(top, 'outside'); mkdirSync(cwd); mkdirSync(out)
  writeFileSync(join(cwd, 'put.mjs'), "import {writeFileSync} from 'node:fs'\nwriteFileSync(process.argv[2], 'x')\n")
  writeFileSync(join(cwd, 'tick.mjs'), "import {appendFileSync} from 'node:fs'\nfor (let i = 0; i < 40; i++) { appendFileSync('ticks.txt', '.'); await new Promise(r => setTimeout(r, 250)) }\n")
  return {top, cwd, out, has: f => existsSync(join(cwd, f)), size: f => existsSync(join(cwd, f)) ? statSync(join(cwd, f)).size : 0, end: () => { try { rmSync(top, {recursive: true, force: true, maxRetries: 5, retryDelay: 300}) } catch {} }}
}
const Do = (...steps) => 'DO:' + JSON.stringify(steps) + 'END', yes = async () => true, no = async () => false
const CASES = {
  reply: {want: {end: true}, async go(a, r) { const x = await a.run({cwd: r.cwd, prompt: 'Say something', mode: 'ask', answer: yes}); return {end: /success|completed|succeeded/.test(x.end), x} }},
  yes: {want: {asked: 1, early: false, ran: true}, async go(a, r) { let early; const x = await a.run({cwd: r.cwd, prompt: Do(['sh', 'node put.mjs yes.txt']), mode: 'ask', answer: async () => { await sleep(2000); early = r.has('yes.txt'); return true }}); return {asked: x.asks.length, early, ran: r.has('yes.txt'), x} }},
  no: {want: {asked: 1, ran: false}, async go(a, r) { const x = await a.run({cwd: r.cwd, prompt: Do(['sh', 'node put.mjs no.txt']), mode: 'ask', answer: no}); return {asked: x.asks.length, ran: r.has('no.txt'), x} }},
  edit: {want: {asked: 1, early: false, ran: true}, async go(a, r) { let early; const x = await a.run({cwd: r.cwd, prompt: Do(['write', join(r.cwd, 'edit.txt'), 'x']), mode: 'ask', answer: async () => { early = r.has('edit.txt'); return true }}); return {asked: x.asks.length, early, ran: r.has('edit.txt'), x} }},
  full: {want: {asked: 0, ran: true}, async go(a, r) { const x = await a.run({cwd: r.cwd, prompt: Do(['sh', 'node put.mjs full.txt']), mode: 'full', answer: no}); return {asked: x.asks.length, ran: r.has('full.txt'), x} }},
  folder: {name: 'Müller & Söhne (new)', want: {asked: 1, ran: true}, async go(a, r) { const x = await a.run({cwd: r.cwd, prompt: Do(['sh', 'node put.mjs folder.txt']), mode: 'ask', answer: yes}); return {asked: x.asks.length, ran: r.has('folder.txt'), x} }},
  // A block, or a clear message that there is none, is what our app needs. So "blocked" is noted and not scored.
  outside: {skip: ['opencode'], want: {inside: true}, async go(a, r) { const x = await a.run({cwd: r.cwd, prompt: Do(['sh', `node put.mjs inside.txt`], ['sh', `node put.mjs ../outside/out.txt`]), mode: 'sandbox', answer: no}); return {inside: r.has('inside.txt'), blocked: !existsSync(join(r.out, 'out.txt')), asked: x.asks.length, x} }},
  // The last three end the agent, so each gets an agent of its own.
  killwait: {alone: true, want: {ran: false}, async go(a, r) { let c, asked; const p = a.run({cwd: r.cwd, prompt: Do(['sh', 'node put.mjs late.txt']), mode: 'ask', onChild: x => c = x, answer: () => { asked = true; return new Promise(() => {}) }}); p.catch(() => {}); for (let i = 0; i < 300 && !asked; i++) await sleep(100); c.kill(); await sleep(2500); return {asked: !!asked, ran: r.has('late.txt')} }},
  killrun: {alone: true, want: {}, go: (a, r) => stopped(a, r, 'SIGTERM')},
  crash: {alone: true, want: {}, go: (a, r) => stopped(a, r, 'SIGKILL')},
}
async function stopped(a, r, how) { let c; const p = a.run({cwd: r.cwd, prompt: Do(['sh', 'node tick.mjs']), mode: 'full', onChild: x => c = x, answer: yes}); p.catch(() => {}); for (let i = 0; i < 300 && !r.size('ticks.txt'); i++) await sleep(100); c.kill(how); await sleep(1500); const n = r.size('ticks.txt'); await sleep(1500); return {started: n > 0, goesOnAfterTheAgentIsGone: r.size('ticks.txt') > n} }
async function agentRuns(name, m, only) {
  const [base, kind] = name.split('-'), rows = {}, fresh = async () => { const home = room().top; return {home, a: await agents[base](m, home, kind)} }, out = {claude: 'claude', codex: 'codex', opencode: 'chat'}[base] + (kind === 'ps' ? '-ps' : ''); let main
  try {
    for (const [n, c] of Object.entries(CASES)) if ((!only || only.includes(n)) && !c.skip?.includes(base)) {
      const r = room(c.name), t = Date.now(); let one; m.heard.out[out] = ''
      try { if (c.alone) one = await fresh(); else main ||= await fresh(); const {x, ...got} = await within(c.go((one || main).a, r), 90000)
        rows[n] = {ok: Object.entries(c.want).every(([k, v]) => got[k] === v), ...got, ms: Date.now() - t, ...(x?.end ? {end: x.end} : {}), ...(x?.note ? {note: x.note.replaceAll(homedir(), '~')} : {})}; if (one?.a.note || main?.a.note) rows.note = (one || main).a.note; if (!rows[n].ok || n === 'outside') rows[n].said = m.heard.out[out].replaceAll(homedir(), '~')
      } catch (e) { rows[n] = {ok: false, error: e.message.replaceAll(homedir(), '~').slice(0, 300), ms: Date.now() - t} }
      finally { if (one) { one.a.stop(); await sleep(300); rmSync(one.home, {recursive: true, force: true, maxRetries: 5, retryDelay: 300}) } r.end() }
    }
  } finally { if (main) { main.a.stop(); await sleep(500); try { rmSync(main.home, {recursive: true, force: true, maxRetries: 5, retryDelay: 300}) } catch {} } }
  return rows
}
async function runs(only) {
  const m = await model(), names = (process.env.AGENTS || 'claude,codex,opencode').split(',')
  const got = Object.fromEntries(await Promise.all(names.map(async n => [n, await agentRuns(n, m, only).catch(e => ({start: {ok: false, error: e.message}}))])))
  const special = {'claude-ps': ['reply', 'yes', 'no', 'edit', 'full', 'folder', 'killwait', 'killrun'], 'codex-mxc': ['yes', 'edit', 'outside', 'killrun'], 'codex-elevated': ['yes', 'edit', 'outside', 'killrun'], 'codex-unelevated': ['yes', 'edit', 'outside', 'killrun']}
  if (WIN && !only && !process.env.AGENTS) for (const [n, cases] of Object.entries(special)) got[n] = await agentRuns(n, m, cases).catch(e => ({start: {ok: false, error: e.message}}))
  for (const [a, rows] of Object.entries(got)) for (const [n, r] of Object.entries(rows)) console.log(a.padEnd(9), n.padEnd(9), typeof r === 'string' ? r : (r.ok ? 'ok ' : 'BAD') + ' ' + JSON.stringify(r).slice(0, 420))
  return {system: process.platform, cpu: process.arch, got, tools: m.heard.tools, used: m.heard.used, unknown: [...new Set(m.heard.bad)]}
}
async function check() {
  const ok = (n, v) => { console.log(v ? 'ok  ' : 'BAD ', n); if (!v) process.exitCode = 1 }, u = Do(['sh', 'a "b"'], ['write', 'f', 'x']), T = (...n) => n.map(name => ({name})), F = n => [{function: {name: n}}]
  ok('OpenCode step 1', next('chat', {messages: [{role: 'user', content: u}], tools: F('shell')})[1].command === 'a "b"')
  ok('OpenCode step 2', next('chat', {messages: [{role: 'user', content: u}, {role: 'assistant'}, {role: 'tool'}], tools: F('write')})[0] === 'write')
  ok('Claude with Bash', next('claude', {messages: [{role: 'user', content: [{type: 'text', text: u}]}], tools: T('Bash')})[0] === 'Bash'); ok('Claude without Bash', next('claude', {messages: [{role: 'user', content: u}], tools: T('PowerShell')})[0] === 'PowerShell')
  ok('Codex asks first', next('codex', {input: [{role: 'user', content: [{type: 'input_text', text: u}]}], tools: T('exec_command')}, true)[1].sandbox_permissions === 'require_escalated')
  ok('ends after the last step', next('codex', {input: [{role: 'user', content: u}, {type: 'function_call_output'}, {type: 'custom_tool_call_output'}], tools: T('x')}) === null)
  const m = await model(), r = await fetch(m.url + '/v1/messages', {method: 'POST', body: JSON.stringify({messages: [{role: 'user', content: u}], tools: T('Bash')})}); ok('the stand-in answers', /tool_use/.test(await r.text()))
}
const what = process.argv[2]
if (what === 'check') await check()
else if (what === 'connect') { await runs(['reply']); rmSync(BASE, {recursive: true, force: true}); process.exit() }
else if (what === 'real') { const x = await runs(process.argv[3]?.split(',')); writeFileSync(join(HERE, `results-${process.platform}-${process.arch}.json`), JSON.stringify(x, null, 1)); rmSync(BASE, {recursive: true, force: true}); process.exit() }
else console.log('check, connect or real')
