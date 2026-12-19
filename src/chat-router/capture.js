import { spawn } from 'node:child_process'
import { isAbsolute } from 'node:path'

const maxOutput = 64 * 1024

function parseManifest(chunks) {
  let manifest
  try {
    const json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
    manifest = JSON.parse(json)?.manifest
  } catch {
    // Parser diagnostics can contain the original message.
    throw new Error('Invalid capture response')
  }
  if (typeof manifest !== 'string' || !isAbsolute(manifest) || /\p{Cc}/u.test(manifest)) {
    throw new Error('Invalid capture manifest path')
  }
  return manifest
}

export async function capture(executable, input, { cwd, signal, timeoutMs = 60_000 } = {}) {
  if (typeof executable !== 'string' || !isAbsolute(executable)) throw new Error('Invalid capture executable')
  if (signal?.aborted) throw new Error('Capture cancelled')
  let child
  let request
  const grouped = process.platform !== 'win32'
  try {
    request = JSON.stringify(input)
    if (request === undefined) throw new Error()
    child = spawn(executable, [], { cwd, shell: false, detached: grouped, stdio: 'pipe' })
  } catch {
    throw new Error('Cannot start capture')
  }

  const chunks = []
  await new Promise((resolve, reject) => {
    let failure
    let bytes = 0
    function stop(message) {
      if (failure) return
      failure = new Error(message)
      if (!child.pid) return
      // A helper may still own the pipes after the executable exits.
      try {
        if (grouped) process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
    }
    const abort = () => stop('Capture cancelled')
    const timer = setTimeout(() => stop('Capture timed out'), timeoutMs)
    signal?.addEventListener('abort', abort, { once: true })
    child.on('error', () => stop('Cannot start capture'))
    for (const stream of child.stdio) stream.on('error', () => stop('Capture pipe failed'))
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', chunk => {
        bytes += chunk.length
        if (bytes > maxOutput) stop('Capture output too large')
        else if (stream === child.stdout) chunks.push(chunk)
      })
    }
    child.once('close', code => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (failure) reject(failure)
      else if (code !== 0) reject(new Error('Capture failed'))
      else resolve()
    })
    child.stdin.end(request + '\n')
  })
  return parseManifest(chunks)
}