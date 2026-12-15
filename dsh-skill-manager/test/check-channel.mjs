/**
 * Offline checks for the browser-facing RPC channel: envelope handling, the
 * request-body limit, and every failure branch, driven through fake node:http
 * request/response objects. It also covers the DSH 0.3 admission migration:
 * the channel serves without any Connection service, and the real plugin entry
 * registers an explicit `auth: 'required'` prefix route on a WebServer.
 *
 *   node test/check-channel.mjs
 */
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'

const { serveChannelRequest, endpointFromPath, MAX_BODY_BYTES } = await import(new URL('../lib/channel.js', import.meta.url).href)

const CHANNEL = '/skill-manager'
const failures = []
const check = (label, condition, detail = '') => {
  if (condition) return
  failures.push(`${label}${detail === '' ? '' : `: ${detail}`}`)
}

/** Minimal node:http request stand-in. */
function makeRequest({ method = 'POST', url = `${CHANNEL}/state`, headers = { 'content-type': 'application/json' }, body = '' } = {}) {
  const request = new EventEmitter()
  request.method = method
  request.url = url
  request.headers = headers
  request.destroyed = false
  request.paused = false
  request.destroy = () => {
    request.destroyed = true
  }
  request.pause = () => {
    request.paused = true
  }
  request.resume = () => {
    request.paused = false
  }
  setImmediate(() => {
    if (body !== '') request.emit('data', Buffer.from(body, 'utf8'))
    request.emit('end')
  })
  return request
}

/** Minimal node:http response stand-in capturing status and body. */
function makeResponse() {
  const response = {
    status: 0,
    headers: {},
    body: '',
    writableEnded: false,
    destroyed: false,
    writeHead(status, headers) {
      response.status = status
      response.headers = headers ?? {}
      return response
    },
    end(body, callback) {
      response.body = body ?? ''
      response.writableEnded = true
      if (typeof callback === 'function') setImmediate(callback)
    },
  }
  return response
}

const dispatch = async (endpoint, payload) => {
  if (endpoint === 'boom') throw new Error('dispatch exploded')
  return { endpoint, payload }
}
const envelope = (rpcId, method, payload = {}) => JSON.stringify({ type: 'client-request', rpcId, method, payload })
/** Let an unawaited route-handler promise finish over a few event-loop turns. */
const settle = async (turns = 20) => {
  for (let index = 0; index < turns; index += 1) await new Promise((resolve) => setImmediate(resolve))
}

// ── path parsing ────────────────────────────────────────────────────────────
check('endpoint extraction', endpointFromPath(CHANNEL, '/skill-manager/state') === 'state')
check('nested endpoint extraction', endpointFromPath(CHANNEL, '/skill-manager/roots/list') === 'roots/list')
check('foreign path is ignored', endpointFromPath(CHANNEL, '/skill-manager') === undefined)
check('traversal is ignored', endpointFromPath(CHANNEL, '/skill-manager/../secret') === undefined)

// ── admission migration: no Connection auth plumbing in the channel ─────────
{
  // DSH WebServer admits the route before this handler runs. The handler itself
  // takes only `channel` and `dispatch`; no connection service is present.
  const response = makeResponse()
  await serveChannelRequest({ channel: CHANNEL, dispatch }, makeRequest({ body: envelope('r0', 'state', { a: 1 }) }), response)
  const parsed = JSON.parse(response.body)
  check('the channel serves without a connection option', response.status === 200 && parsed.result.ok === true && parsed.result.value.endpoint === 'state', `${String(response.status)} ${response.body}`)

  // A leftover connection-shaped option must not be read at all: the removed
  // Connection auth fence no longer exists, so touching such an option would
  // be a regression. The getter makes that regression fail loudly.
  let connectionRead = false
  const options = { channel: CHANNEL, dispatch }
  Object.defineProperty(options, 'connection', {
    enumerable: true,
    get() {
      connectionRead = true
      throw new Error('the channel must not read connection')
    },
  })
  const trapped = makeResponse()
  let trappedError
  try {
    await serveChannelRequest(options, makeRequest({ body: envelope('r0a', 'state') }), trapped)
  } catch (error) {
    trappedError = error
  }
  check('the channel never reads a connection option', connectionRead === false && trappedError === undefined, String(trappedError?.message ?? ''))
  check('a leftover connection option cannot change the response', trapped.status === 200 && JSON.parse(trapped.body).result.ok === true, String(trapped.status))

  // The handler is admission-agnostic: a request carrying no cookie and a
  // foreign Origin is served here, because rejecting it is WebServer's job.
  const foreign = makeResponse()
  await serveChannelRequest(
    { channel: CHANNEL, dispatch },
    makeRequest({ headers: { 'content-type': 'application/json', origin: 'https://foreign.invalid' }, body: envelope('r0b', 'state') }),
    foreign,
  )
  check('the handler performs no cookie or Origin fence of its own', foreign.status === 200 && JSON.parse(foreign.body).result.ok === true, String(foreign.status))
}

// ── transport-level branches ────────────────────────────────────────────────
for (const [label, options, status] of [
  ['GET is 404', { method: 'GET' }, 404],
  ['a foreign path is 404', { url: '/elsewhere/state' }, 404],
  ['wrong content type is 415', { headers: { 'content-type': 'text/plain' } }, 415],
  ['malformed JSON is 400', { body: '{not json' }, 400],
]) {
  const response = makeResponse()
  await serveChannelRequest({ channel: CHANNEL, dispatch }, makeRequest(options), response)
  check(label, response.status === status, `got ${String(response.status)}`)
}

// ── envelope branches ───────────────────────────────────────────────────────
{
  const response = makeResponse()
  await serveChannelRequest({ channel: CHANNEL, dispatch }, makeRequest({ body: JSON.stringify({ method: 'state' }) }), response)
  const parsed = JSON.parse(response.body)
  check('invalid envelope is a 200 failure', response.status === 200 && parsed.result.ok === false)
  check('invalid envelope code', parsed.result.error.code === 'gateway/bad-request')
  check('invalid envelope echoes a correlation id', typeof parsed.rpcId === 'string')
}
{
  const response = makeResponse()
  await serveChannelRequest({ channel: CHANNEL, dispatch }, makeRequest({ body: envelope('r1', 'other') }), response)
  const parsed = JSON.parse(response.body)
  check('method mismatch is refused', parsed.result.ok === false && parsed.result.error.message.includes('does not match endpoint'))
}
{
  const oversized = JSON.stringify({
    type: 'client-request',
    rpcId: 'r2',
    method: 'state',
    payload: { pad: 'x'.repeat(MAX_BODY_BYTES + 1024) },
  })
  const response = makeResponse()
  await serveChannelRequest({ channel: CHANNEL, dispatch }, makeRequest({ body: oversized }), response)
  check('oversized body is 413', response.status === 413, `got ${String(response.status)}`)
}

// ── success and dispatch failure ────────────────────────────────────────────
{
  const response = makeResponse()
  await serveChannelRequest({ channel: CHANNEL, dispatch }, makeRequest({ body: envelope('r3', 'state', { a: 1 }) }), response)
  const parsed = JSON.parse(response.body)
  check('success envelope', response.status === 200 && parsed.type === 'server-response' && parsed.rpcId === 'r3' && parsed.result.ok === true)
  check('payload is forwarded', parsed.result.value.endpoint === 'state' && parsed.result.value.payload.a === 1)
}
{
  const response = makeResponse()
  await serveChannelRequest({ channel: CHANNEL, dispatch }, makeRequest({ url: `${CHANNEL}/boom`, body: envelope('r4', 'boom') }), response)
  const parsed = JSON.parse(response.body)
  check('dispatch failure is a 200 failure branch', response.status === 200 && parsed.result.ok === false)
  check('dispatch failure names the endpoint', parsed.result.error.code === 'skill-manager/boom' && parsed.result.error.message === 'dispatch exploded')
  check('dispatch failure details are an object', typeof parsed.result.error.details === 'object')
}
{
  const response = makeResponse()
  await serveChannelRequest({ channel: CHANNEL, dispatch }, makeRequest({ body: envelope('r5', 'state', { text: '中文字符' }) }), response)
  check('the response declares its byte length', Number(response.headers['content-length']) === Buffer.byteLength(response.body))
}
{
  const response = makeResponse()
  const tooLarge = 'x'.repeat(MAX_BODY_BYTES + 2048)
  const body = JSON.stringify({ type: 'client-request', rpcId: 'r6', method: 'state', payload: { text: tooLarge } })
  const request = makeRequest({ body })
  await serveChannelRequest({ channel: CHANNEL, dispatch }, request, response)
  check('a body over the cap is refused before parsing', response.status === 413)
  check('an oversized request is paused rather than buffered', request.paused === true)
  check('an oversized request keeps the socket long enough to answer', request.destroyed === false)
  await new Promise((resolve) => setTimeout(resolve, 5))
  check('the socket is closed once the 413 has been flushed', request.destroyed === true)
}

// ── robustness: disconnected and aborted requests ───────────────────────────
{
  // The browser navigated away while the host was still answering: writing to a
  // finished response must not throw and must not reject the handler.
  const response = makeResponse()
  response.writableEnded = true
  await serveChannelRequest({ channel: CHANNEL, dispatch }, makeRequest({ body: envelope('r7', 'state') }), response)
  check('an already finished response is left alone', response.status === 0, String(response.status))
}
{
  // The client hung up mid-body: the read must settle instead of leaving the
  // route handler awaiting a request that will never end.
  const request = new EventEmitter()
  request.method = 'POST'
  request.url = `${CHANNEL}/state`
  request.headers = { 'content-type': 'application/json' }
  request.destroy = () => {}
  request.pause = () => {}
  const response = makeResponse()
  setImmediate(() => {
    request.emit('data', Buffer.from('{"type":"client-request",', 'utf8'))
    request.emit('aborted')
  })
  const settled = await Promise.race([
    serveChannelRequest({ channel: CHANNEL, dispatch }, request, response).then(() => 'served'),
    new Promise((resolve) => setTimeout(() => resolve('hung'), 250)),
  ])
  check('an aborted request settles', settled === 'served', settled)
  check('an aborted request is a 400', response.status === 400, String(response.status))
}
{
  // A broken URL must stay a status code, never a throw.
  const response = makeResponse()
  await serveChannelRequest({ channel: CHANNEL, dispatch }, makeRequest({ url: 'http://[bad' }), response)
  check('an unparseable URL is 404', response.status === 404, String(response.status))
}

// ── admission migration: the real plugin registers an authenticated route ───
{
  const index = await import(new URL('../lib/index.js', import.meta.url).href)
  const routes = []
  let routeDisposals = 0
  const ctx = new Context()
  ctx.provide('webServer', {
    register(route) {
      routes.push(route)
      return () => {
        routeDisposals += 1
      }
    },
  })
  const plugin = { name: 'dsh-skill-manager-channel-check', inject: [], apply: index.apply, Config: index.Config }
  const fiber = ctx.plugin(plugin, { dshHome: join(tmpdir(), 'dsh-skill-manager-channel-check') })
  await fiber
  await settle()
  const manager = ctx.get('skillManager')
  const route = routes[0]
  check('the plugin registers one prefix route', routes.length === 1 && route?.kind === 'prefix' && route?.path === index.CHANNEL, `routes=${String(routes.length)}`)
  check('the prefix route explicitly requires authentication', route?.auth === 'required', String(route?.auth))
  check('the route reports its registered state', manager?.channel.state === 'registered', String(manager?.channel.state))
  check('registration needs no Connection service', ctx.get('connection') === undefined)

  // Call the route the way WebServer does after admission: this is the plugin's
  // real registration closure, not the standalone channel function.
  const served = makeResponse()
  route.handler(makeRequest({ body: envelope('r9', 'state') }), served)
  await settle()
  const parsed = JSON.parse(served.body)
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  check('the registered handler serves a state snapshot', served.status === 200 && parsed.result.ok === true && parsed.result.value.version === index.VERSION, `${String(served.status)} ${served.body}`)
  check('the snapshot version matches the package manifest', parsed.result.value.version === manifest.version, `${String(parsed.result.value.version)} vs ${String(manifest.version)}`)
  check('the snapshot reports the authenticated channel path', parsed.result.value.channel?.state === 'registered' && parsed.result.value.channel?.path === index.CHANNEL)

  // The route belongs to the plugin lifecycle, so unloading removes it.
  await fiber.dispose()
  await settle()
  check('disposing the plugin removes the route', routeDisposals === 1, String(routeDisposals))
  check('disposal marks the channel closed', manager.channel.state === 'closed', String(manager.channel.state))

  // Without a WebServer there is nothing to register on: the plugin loads, the
  // route stays unregistered, and the snapshot reports it as pending.
  const waiting = new Context()
  const waitingFiber = waiting.plugin(plugin, { dshHome: join(tmpdir(), 'dsh-skill-manager-channel-check') })
  const loaded = await Promise.race([waitingFiber.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 1000))])
  await settle()
  const waitingManager = waiting.get('skillManager')
  check('without a webServer the plugin waits and registers nothing', loaded === true && waitingManager?.channel.state === 'pending', String(waitingManager?.channel.state))
  await waitingFiber.dispose()
}

if (failures.length > 0) {
  console.error(`channel check FAILED (${failures.length})`)
  for (const failure of failures) console.error(' -', failure)
  process.exit(1)
}
console.log('channel check OK')
