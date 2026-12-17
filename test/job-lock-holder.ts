// ABOUTME: Holds a job lock while a competing process tries to record delivery.
// ABOUTME: Publishes the settings change before releasing the marker.
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadJob, stateDir } from '../src/job.ts'

const [lock, id] = process.argv.slice(2)
if (!lock || !id) throw new Error('Expected lock path and job id')
mkdirSync(lock, { recursive: true })
const marker = join(lock, `${process.pid}-writer`)
writeFileSync(marker, id)
const job = loadJob(id)
const path = join(stateDir(), 'jobs', `${id}.json`)
console.log('ready')
setTimeout(() => {
  writeFileSync(path + '.writer', JSON.stringify({ ...job, settings: { kind: 'unchanged', reason: 'Busy.' } }), { mode: 0o600 })
  renameSync(path + '.writer', path)
  rmSync(marker)
}, 350)
