/**
 * Offline simulation for dsh-file-versioner.
 *
 * Runs the plugin against a throwaway directory under the OS temp folder with
 * a fake Cordis context, then checks the version files it produces. The plugin
 * ignores its own package directory, so the sandbox must live outside it.
 */
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

const sandbox = path.join(os.tmpdir(), `dsh-file-versioner-sim-${process.pid}`)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let failures = 0
function check(condition, label) {
  if (condition) console.log(`  ok  ${label}`)
  else {
    failures += 1
    console.log(`FAIL  ${label}`)
  }
}

async function listFiles() {
  const out = []
  for (const entry of await fsp.readdir(sandbox, { withFileTypes: true })) {
    if (entry.isDirectory()) continue
    out.push(entry.name)
  }
  return out.sort()
}

async function main() {
  await fsp.rm(sandbox, { recursive: true, force: true })
  await fsp.mkdir(sandbox, { recursive: true })

  const listeners = new Map()
  let tool
  const fakeCtx = {
    on(name, fn) {
      listeners.set(name, fn)
      return () => listeners.delete(name)
    },
    effect(fn) {
      fn()
      return () => {}
    },
    get(name) {
      if (name === 'workingDirectory') {
        return { defaultDirectory: sandbox, get: () => sandbox }
      }
      return undefined
    },
    logger: () => ({ warn: (...args) => console.log('  [warn]', ...args) }),
    tools: {
      register(definition) {
        tool = definition
        return () => {}
      },
    },
  }
  const emit = (name, ...args) => listeners.get(name)?.(...args)
  const session = { id: 'session-sim', header: { cwd: sandbox } }

  // Existing lineage plus an unrelated document that must not interfere.
  await fsp.writeFile(path.join(sandbox, 'report.docx'), 'draft A')
  await fsp.writeFile(path.join(sandbox, 'report_v1.0.docx'), 'draft zero')
  await fsp.writeFile(path.join(sandbox, 'old_V1.0.docx'), 'older draft')
  await fsp.writeFile(path.join(sandbox, 'notes.md'), 'notes')

  apply(fakeCtx, { scanIntervalMs: 1000, settleMs: 0, backupObjects: true })
  emit('session/created', session)
  await sleep(1600)

  let files = await listFiles()
  check(files.includes('report.docx'), 'seed leaves the working file in place')
  check(!files.includes('report_v2.0.docx'), 'seed creates no version on first sight')

  // Agent turn: rewrites the working file, then the turn ends.
  emit('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  await fsp.writeFile(path.join(sandbox, 'report.docx'), 'draft B from agent')
  emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await sleep(600)
  files = await listFiles()
  check(files.includes('report_v2.0.docx'), 'agent turn creates v2.0 after an existing v1.0')
  check((await fsp.readFile(path.join(sandbox, 'report_v2.0.docx'), 'utf8')) === 'draft B from agent', 'v2.0 copies the agent content')

  // Re-saving identical bytes creates nothing.
  emit('session/event', session, { type: 'turn/start', data: { turn: 2 } })
  emit('session/event', session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  await sleep(600)
  files = await listFiles()
  check(!files.includes('report_v3.0.docx'), 'unchanged turn creates no version')

  // Human edit of the working file while idle -> next minor version.
  await fsp.writeFile(path.join(sandbox, 'report.docx'), 'human edit of working copy')
  await sleep(2600)
  files = await listFiles()
  check(files.includes('report_v2.1.docx'), 'human edit of the working file creates v2.1')
  check((await fsp.readFile(path.join(sandbox, 'report_v2.1.docx'), 'utf8')) === 'human edit of working copy', 'v2.1 copies the human content')

  // Human edit of a version file in place -> v2.2.
  await fsp.writeFile(path.join(sandbox, 'report_v2.0.docx'), 'human edit of v2.0 in place')
  await sleep(2600)
  files = await listFiles()
  check(files.includes('report_v2.2.docx'), 'in-place edit of v2.0 creates v2.2')
  check((await fsp.readFile(path.join(sandbox, 'report_v2.2.docx'), 'utf8')) === 'human edit of v2.0 in place', 'v2.2 copies the edited bytes')

  // Tool surface.
  const exec = { agent: { id: session.id, session } }
  const list = await tool.execute({ action: 'list' }, exec)
  check(list.ok && list.text.includes('report'), 'list reports the tracked document')
  const history = await tool.execute({ action: 'history', file: 'report.docx' }, exec)
  check(history.ok && history.text.includes('v2.2') && history.text.includes('就地修改'), 'history lists v2.2 and flags the edited snapshot')
  const snapshot = await tool.execute({ action: 'snapshot', file: 'report.docx' }, exec)
  check(snapshot.ok && snapshot.text.includes('v3.0'), 'snapshot creates v3.0 on demand')
  const identical = await tool.execute({ action: 'snapshot', file: 'report.docx' }, exec)
  check(identical.ok && identical.text.includes('未重复创建'), 'snapshot of identical bytes does not duplicate')

  check(!files.some((f) => f.startsWith('report_V')), 'uppercase tag of an unrelated file does not leak')

  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed')
  await fsp.rm(sandbox, { recursive: true, force: true })
  process.exit(failures ? 1 : 0)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
