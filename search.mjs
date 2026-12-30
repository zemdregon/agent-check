// Which small search model can run on the customer's computer?
//   node search.mjs check                    checks the sums and the word search. No model is used.
//   node search.mjs get <folder>             downloads the two models (0.95 GB) and checks them
//   node search.mjs real <folder>            made-up chats: how good, how fast, how much memory
// Needs llama-server from llama.cpp (LLAMA=<path>). Everything here is made up and may be public. The private parts are in own.mjs.
import {execFileSync, spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {Readable} from 'node:stream'
import {pipeline} from 'node:stream/promises'
const HERE = import.meta.dirname, sleep = ms => new Promise(r => setTimeout(r, ms))
export const MODELS = {
  'EmbeddingGemma 2': {file: 'embeddinggemma-2-Q8_0.gguf', from: 'ggml-org/embeddinggemma-2-GGUF', sha: '2188ac1deca4b77dffefd603c2776a9d76d9d74ec01841392982ebb840b09135', pooling: 'mean', ask: q => 'task: search result | query: ' + q, doc: (t, title) => `title: ${title || 'none'} | text: ${t}`, sizes: [768, 256]},
  'Qwen3 Embedding 0.6B': {file: 'Qwen3-Embedding-0.6B-Q8_0.gguf', from: 'Qwen/Qwen3-Embedding-0.6B-GGUF', sha: '06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439', pooling: 'last', ask: q => 'Instruct: Given a question about past work, find the note that answers it\nQuery:' + q, doc: (t, title) => (title ? title + '\n' : '') + t, sizes: [1024, 256]}}
const lines = f => readFileSync(join(HERE, f), 'utf8').split('\n').filter(l => l && !l.startsWith('#')).map(l => l.split(' | '))
export const CHATS = lines('chats.txt').map(([id, project, ...t]) => ({id, title: project, text: t.join(' | ')}))
export const ASKS = lines('questions.txt').map(([ids, kind, ...q]) => ({right: ids.split(','), kind, q: q.join(' | ')}))

// ---- sums ----
export const words = t => t.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []
export function wordSearch(docs) {
  const bags = docs.map(d => { const m = new Map(); for (const w of words(d.title + ' ' + d.text)) m.set(w, (m.get(w) || 0) + 1); return m }), len = bags.map(b => [...b.values()].reduce((a, x) => a + x, 0)), avg = len.reduce((a, b) => a + b, 0) / len.length, df = new Map()
  for (const b of bags) for (const w of b.keys()) df.set(w, (df.get(w) || 0) + 1)
  return q => { const ws = new Set(words(q)); return bags.map((b, i) => { let s = 0; for (const w of ws) { const f = b.get(w); if (f) s += Math.log(1 + (docs.length - df.get(w) + .5) / (df.get(w) + .5)) * f * 2.2 / (f + 1.2 * (.25 + .75 * len[i] / avg)) } return s }) }
}
export const cut = (v, n) => { const x = v.slice(0, n), l = Math.hypot(...x); return x.map(a => a / l) }
export const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }
export const order = scores => scores.map((s, i) => [s, i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]).map(x => x[1])
// Both lists together. A note without any of the words gets nothing from the word search, otherwise its place there would be chance.
export const both = (a, b) => { const s = new Array(a.length).fill(0); order(a).forEach((i, r) => s[i] += 1 / (60 + r)); order(b).forEach((i, r) => { if (b[i] > 0) s[i] += 1 / (60 + r) }); return s }
export function mark(ranks) { const n = ranks.length; return {first: ranks.filter(r => r === 1).length, top5: ranks.filter(r => r <= 5).length, of: n} }
export const place = (scores, docs, right) => order(scores).findIndex(i => right.includes(docs[i].id)) + 1

// ---- the model as a small local server ----
export async function serve(folder, m, {threads, gpu}) {
  const port = 18000 + Math.floor(Math.random() * 2000), child = spawn(process.env.LLAMA || 'llama-server', ['-m', join(folder, m.file), '--embedding', '--pooling', m.pooling, '--host', '127.0.0.1', '--port', String(port), '-c', '8192', '-b', '2048', '-ub', '2048', '-np', '4', '--offline', '-t', String(threads), '-ngl', gpu ? 'all' : '0', ...(gpu ? [] : ['--device', 'none'])], {stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true})
  let log = '', most = 0; for (const s of [child.stdout, child.stderr]) s.on('data', d => log = (log + d).slice(-6000)); child.on('error', e => log += e.message)
  for (let i = 0; i < 600; i++) { if (child.exitCode !== null) throw Error('model did not start: ' + log.slice(-400)); if (await fetch(`http://127.0.0.1:${port}/health`).then(r => r.ok, () => false)) break; await sleep(100) }
  const mem = () => { try { const kb = process.platform === 'win32' ? +execFileSync('powershell', ['-NoProfile', '-c', `(Get-Process -Id ${child.pid}).WorkingSet64/1KB`]) : +execFileSync('ps', ['-o', 'rss=', '-p', String(child.pid)]); most = Math.max(most, kb / 1024) } catch {} }
  return {async embed(input) { const out = []; for (let i = 0; i < input.length; i += 16) { const r = await fetch(`http://127.0.0.1:${port}/v1/embeddings`, {method: 'POST', headers: {'content-type': 'application/json', connection: 'close'}, body: JSON.stringify({input: input.slice(i, i + 16)})}).catch(async e => { await sleep(1000); throw Error(`the model stopped (${e.cause?.code || e.message}, exit ${child.exitCode ?? child.signalCode}): ${log.slice(-1500)}`) }), j = await r.json(); if (!r.ok) throw Error(JSON.stringify(j).slice(0, 300)); out.push(...j.data.sort((a, b) => a.index - b.index).map(x => x.embedding)) } return out },
    // Only between the jobs: on Windows it takes seconds, and that would spoil the times.
    memory: () => { mem(); return Math.round(most) }, stop: () => child.kill()}
}
const show = (name, marks) => console.log(name.padEnd(44), Object.entries(marks).map(([k, v]) => `${k} ${v.first}/${v.top5}/${v.of}`).join('   '))
const kinds = [...new Set(ASKS.map(a => a.kind))], perKind = ranks => Object.fromEntries([['all', mark(ranks)], ...kinds.map(k => [k, mark(ranks.filter((_, i) => ASKS[i].kind === k))])])

async function quality(folder) {
  const ws = wordSearch(CHATS), W = ASKS.map(a => ws(a.q)), out = {}; const add = (n, S) => { out[n] = perKind(S.map((s, i) => place(s, CHATS, ASKS[i].right))); show(n, out[n]) }
  console.log('right chat on place 1 / in the first 5 / of'); add('only words', W)
  for (const [name, m] of Object.entries(MODELS)) {
    let s
    try { s = await serve(folder, m, {threads: 4, gpu: false})
      const D = await s.embed(CHATS.map(c => m.doc(c.text, c.title))), Q = await s.embed(ASKS.map(a => m.ask(a.q)))
      for (const n of m.sizes) { const d = D.map(v => cut(v, n)), S = Q.map(q => { const c = cut(q, n); return d.map(v => dot(v, c)) }); add(`${name}, ${n} numbers`, S); add(`${name}, ${n} numbers + words`, S.map((s, i) => both(s, W[i]))) }
    } catch (e) { out[name] = {error: e.message}; console.log(name, 'FAILED', e.message) } finally { s?.stop() }
  } return out
}
async function speed(folder) {
  // 96 texts of about 120 words, close to a real note
  const long = Array.from({length: 96}, (_, i) => Array.from({length: 6}, (_, k) => CHATS[(i * 7 + k * 11) % CHATS.length].text).join(' ')), out = []
  for (const [name, m] of Object.entries(MODELS)) for (const how of [{threads: 2, gpu: false}, {threads: 4, gpu: false}, ...(process.platform === 'darwin' ? [{threads: 4, gpu: true}] : [])]) {
    let s; const t0 = Date.now()
    try { s = await serve(folder, m, how); const start = Date.now() - t0; await s.embed([m.doc(long[0])]); const t = Date.now(); await s.embed(long.map(x => m.doc(x))); const per = long.length / ((Date.now() - t) / 1000), t2 = Date.now(); for (let i = 0; i < 20; i++) await s.embed([m.ask(ASKS[i].q)])
      const ask = (Date.now() - t2) / 20
      const r = {name, ...how, startMs: start, textsPerSecond: +per.toFixed(1), oneQuestionMs: Math.round(ask), memoryMB: s.memory(), hoursFor20000: +(20000 / per / 3600).toFixed(2)}; out.push(r); console.log(JSON.stringify(r)) } catch (e) { out.push({name, ...how, error: e.message}); console.log(name, JSON.stringify(how), 'FAILED', e.message.slice(0, 300)) } finally { s?.stop(); await sleep(500) }
  } return out
}
async function get(folder) {
  mkdirSync(folder, {recursive: true})
  for (const m of Object.values(MODELS)) { const f = join(folder, m.file); if (!existsSync(f)) { const r = await fetch(`https://huggingface.co/${m.from}/resolve/main/${m.file}`); if (!r.ok) throw Error(m.file + ' ' + r.status); await pipeline(Readable.fromWeb(r.body), createWriteStream(f + '.part')); renameSync(f + '.part', f) }
    const h = createHash('sha256'); await pipeline(createReadStream(f), h); if (h.digest('hex') !== m.sha) throw Error(m.file + ' is not the file we expect'); console.log(m.file, 'is right') }
}
function check() {
  const ok = (n, v) => { console.log(v ? 'ok  ' : 'BAD ', n); if (!v) process.exitCode = 1 }, ids = new Set(CHATS.map(c => c.id))
  ok(`${CHATS.length} chats, ${ASKS.length} questions, every answer exists`, ids.size === CHATS.length && ASKS.every(a => a.right.length && a.right.every(r => ids.has(r)) && a.q))
  const ws = wordSearch(CHATS), at = q => place(ws(q), CHATS, ['3']); ok('word search finds an error code', at('What was E4031 again?') === 1); ok('order', order([1, 3, 2]).join() === '1,2,0'); ok('both lists', order(both([3, 2, 1], [1, 3, 2]))[0] === 1); ok('no word, no points', order(both([1, 3, 2], [0, 0, 0])).join() === '1,2,0')
  ok('cut keeps length 1', Math.abs(Math.hypot(...cut([3, 4, 9], 2)) - 1) < 1e-9); ok('marks', JSON.stringify(mark([1, 4, 9])) === '{"first":1,"top5":2,"of":3}')
}
export const save = (n, x) => writeFileSync(join(HERE, `${n}-${process.platform}-${process.arch}.json`), JSON.stringify(x, null, 1))
if (import.meta.main) {
  const [what, folder] = process.argv.slice(2)
  if (what === 'check') check(); else if (what === 'get') await get(folder); else if (what === 'real') save('results', {quality: await quality(folder), speed: await speed(folder)}); else console.log('check, get or real')
}
