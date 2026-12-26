/* eslint-disable no-undef */
import { createSentry } from '@kavach/sentry'
import { zeroLogger } from '@kavach/logger'
import { sanitizeError } from '@kavach/query'
import { pick } from 'ramda'
import { writable } from 'svelte/store'
import { HTTP_STATUS_MESSAGES, MESSAGES } from './messages.js'
import { RUNNING_ON } from './constants.js'
import { setHeaderCookies } from './internal.js'
import * as loginCache from './loginCache.js'
import { getUserInfo } from './provider.js'
import { getRequestData } from './request.js'
import { injectLandingGuard, revealAfterSync, stripLandingFragment } from './landing.js'

const pass = async () => {
	/* Used as a placeholder */
}
export const authStatus = writable()

/**
  * Parse auth errors from url, log them and provide error to callback
  *
  * @param {import('kavach').AuthAdapter} adapter
  * @param {import('./types').KavachAgents}     agents
  * @param {import('./types').CompositeURL}     url

*/
function handleAuthUrlError(adapter, agents, url) {
	const logger = agents.logger.getContextLogger({
		method: 'handleAuthUrlError'
	})
	const error = adapter.parseUrlError(url)
	if (error) {
		// Log origin + pathname only: the full URL can carry fragment
		// access tokens and query credentials into the log stream.
		const safeUrl =
			typeof url === 'string'
				? url.split('#')[0].split('?')[0]
				: `${url.origin ?? ''}${url.pathname ?? ''}`
		logger.error({
			message: error.message,
			data: { url: safeUrl },
			error
		})
		authStatus.set({ error, message: error.message })
	}
}

/**
 * Handle sign in using adapter
 *
 * @param {import('kavach').AuthAdapter}     adapter
 * @param {import('./types').KavachAgents}         agents
 * @param {import('kavach').AuthCredentials} credentials
 * @returns {Promise<import('kavach').AuthResponse>}
 */
async function handleSignIn(adapter, agents, credentials) {
	const logger = agents.logger.getContextLogger({ method: 'handleSignIn' })
	const result = await adapter.signIn(credentials)
	authStatus.set(result)
	if (result.error) logger.error({ message: result.error.message, error: result.error })
	if (RUNNING_ON === 'browser' && result.type === 'success' && result.data?.user) {
		cacheLogin(result.data.user, credentials)
		// Adapters that return a full session (e.g. supabase password sign-in)
		// sync it to the server before resolving so the session cookie is set
		// before the app navigates to a protected route. Adapters that return a
		// bare user rely on the SDK's SIGNED_IN event sync in handleAuthChange.
		if (result.data.session) {
			await syncSessionWithServer(agents, 'SIGNED_IN', result.data.session)
		}
	}
	return result
}

/**
 * Cache login info after a successful sign-in.
 *
 * @param {object} user       - user object from auth result
 * @param {object} credentials - the credentials passed to signIn
 */
function cacheLogin(user, credentials) {
	const email = user.email
	if (!email) return

	const meta = user.user_metadata || {}
	const name = meta.full_name || email.split('@')[0]
	const avatar = meta.avatar_url || null
	const provider = credentials.provider || 'email'
	const mode = credentials.provider && credentials.provider !== 'email' ? 'oauth' : 'email'

	loginCache.set({
		email,
		name,
		avatar,
		provider,
		mode,
		lastLogin: Date.now()
	})
}

/**
 * Handle sign up using adapter
 *
 * @param {import('kavach').AuthAdapter}     adapter
 * @param {import('./types').KavachAgents}         agents
 * @param {import('kavach').AuthCredentials} credentials
 * @returns {Promise<import('kavach').AuthResponse>}
 */
async function handleSignUp(adapter, agents, credentials) {
	const logger = agents.logger.getContextLogger({ method: 'handleSignUp' })
	const result = await adapter.signUp(credentials)
	authStatus.set(result)
	if (result.error) logger.error({ message: result.error.message, error: result.error })
	return result
}

/**
 * Resolve the home path — calls home if it is a function, otherwise returns it as-is.
 *
 * @param {string|Function} home
 * @param {object}          session
 * @param {import('@kavach/logger').Logger} logger
 * @returns {Promise<string>}
 */
async function resolveHome(home, session, logger) {
	if (typeof home === 'string') return home
	try {
		return await home(session)
	} catch (err) {
		logger.warn({ message: 'home resolver threw — falling back to /', error: err })
		return '/'
	}
}

/**
 * Handle unauthorized access
 *
 * @param {import('kavach').Sentry} sentry
 * @param {object}                          request
 * @returns {Promise<Response>}
 */
async function handleUnauthorizedAccess(agents, { event, resolve }) {
	const result = agents.sentry.protect(event.url.pathname)

	if (result.status !== 200) {
		if (result.redirect) {
			const { app } = agents.sentry
			const redirect =
				result.redirect === app.home
					? await resolveHome(app.home, event.locals.session, agents.logger)
					: result.redirect
			return new Response('', {
				status: 303,
				headers: { location: event.url.origin + redirect }
			})
		} else {
			return new Response(JSON.stringify({ error: HTTP_STATUS_MESSAGES[result.status] }), {
				status: result.status,
				headers: { 'Content-Type': 'application/json' }
			})
		}
	}
	return agents.pendingLanding
		? resolve(event, { transformPageChunk: injectLandingGuard })
		: resolve(event)
}

/**
 * Returns a cookie header using provided object and options
 *
 * @param {*} session
 * @returns {object} cookie header
 */
const SESSION_COOKIE_VERSION = 'v1'
const hmacKeyCache = new Map()

function base64urlEncode(bytes) {
	let binary = ''
	for (const byte of bytes) binary += String.fromCharCode(byte)
	return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

function base64urlDecode(value) {
	const base64 = value.replaceAll('-', '+').replaceAll('_', '/')
	const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')
	const binary = atob(padded)
	return Uint8Array.from(binary, (c) => c.charCodeAt(0))
}

async function getHmacKey(secret) {
	let key = hmacKeyCache.get(secret)
	if (!key) {
		key = await globalThis.crypto.subtle.importKey(
			'raw',
			new TextEncoder().encode(secret),
			{ name: 'HMAC', hash: 'SHA-256' },
			false,
			['sign', 'verify']
		)
		hmacKeyCache.set(secret, key)
	}
	return key
}

async function signSessionPayload(json, secret) {
	const key = await getHmacKey(secret)
	const payload = base64urlEncode(new TextEncoder().encode(json))
	const signature = await globalThis.crypto.subtle.sign(
		'HMAC',
		key,
		new TextEncoder().encode(payload)
	)
	return `${SESSION_COOKIE_VERSION}.${payload}.${base64urlEncode(new Uint8Array(signature))}`
}

async function verifySessionPayload(value, secret) {
	const parts = value.split('.')
	if (parts.length !== 3 || parts[0] !== SESSION_COOKIE_VERSION) return null
	const [, payload, signature] = parts
	try {
		const key = await getHmacKey(secret)
		const valid = await globalThis.crypto.subtle.verify(
			'HMAC',
			key,
			base64urlDecode(signature),
			new TextEncoder().encode(payload)
		)
		if (!valid) return null
		return JSON.parse(new TextDecoder().decode(base64urlDecode(payload)))
	} catch {
		return null
	}
}

function sessionExpired(payload) {
	return typeof payload?.exp === 'number' && payload.exp * 1000 <= Date.now()
}

export async function setCookieFromSession(session, secret) {
	if (session) {
		const maxAge = session.expires_in ?? 3600 //* 1000
		const payload = {
			...pick(['refresh_token', 'access_token'], session),
			user: getUserInfo(session.user),
			exp: Math.floor(Date.now() / 1000) + maxAge
		}
		const value = secret ? await signSessionPayload(JSON.stringify(payload), secret) : payload
		return setHeaderCookies({ session: value }, { maxAge })
	}
	return setHeaderCookies({ session: null }, { maxAge: 0 })
}
/**
 * Synchronize session with the server
 *
 * @param {object} event
 * @param {import('kavach').AuthAdapter} adapter
 * @param {import('kavach').Sentry}   sentry
 * @returns {object} response
 */
/**
 * Hand the app the INCOMING provider session, once, in memory.
 *
 * This is the only moment a provider token exists on the server: the client
 * POSTs the whole provider session to the session route, and the cookie
 * deliberately keeps only access_token/refresh_token — a third-party credential
 * has no business living in a cookie for the session's lifetime, replayed on
 * every request. An app that needs it (to read the user's organisations at
 * sign-in, say) would otherwise have to persist it or send it a second time
 * from the browser; both are worse than using what is already arriving.
 *
 * The INCOMING session is passed, not the synchronized one: what the adapter
 * returns is derived from the two tokens and no longer carries provider_token.
 *
 * A throw is logged and swallowed. By this point the session is valid, so
 * discarding it over an app-side side-effect would make the user sign in again
 * over something they cannot act on.
 *
 * @param {object} agents
 * @param {object} session the session as the client sent it
 * @param {string} event   the auth event that triggered the sync
 */
async function runSessionSyncHook(agents, session, event) {
	if (typeof agents.onSessionSync !== 'function') return
	try {
		await agents.onSessionSync(session, event)
	} catch (err) {
		agents.logger?.error?.({
			message: 'onSessionSync failed; the session is unaffected',
			data: { error: err instanceof Error ? err.message : String(err) }
		})
	}
}

async function handleSessionSync(event, adapter, sentry, agents = {}) {
	const jsonError = (status, message) =>
		new Response(JSON.stringify({ error: { message } }), {
			status,
			headers: { 'Content-Type': 'application/json' }
		})

	// This endpoint plants the session cookie from a client-supplied
	// session, so it must not be reachable by cross-site simple
	// requests: POST only, JSON content type (forces a preflight for
	// cross-origin calls), same-origin Origin/Referer when present,
	// and the session is read from the body only — never the query
	// string, where tokens would land in logs and history.
	const method = event.request?.method
	if (method && method !== 'POST') return jsonError(405, 'Method not allowed')

	const headers = event.request?.headers
	const origin = headers?.get?.('origin') || headers?.get?.('referer')
	if (origin) {
		try {
			if (new URL(origin).origin !== event.url.origin) return jsonError(403, 'Forbidden')
		} catch {
			return jsonError(403, 'Forbidden')
		}
	}
	const contentType = headers?.get?.('content-type') || ''
	if (typeof headers?.get === 'function' && !contentType.includes('application/json')) {
		return jsonError(415, 'Unsupported media type')
	}

	const data = await getRequestData(event, { includeQuery: false })
	let session = null

	if (data.session) {
		const result = await adapter.synchronize(data.session)

		if (!result.error) {
			session = result.data.session
			await runSessionSyncHook(agents, data.session, data.event)
		} else {
			agents.logger?.error?.({
				message: 'session sync failed',
				data: { error: result.error?.message ?? 'invalid session' }
			})
			sentry.setSession(null)
			const clearHeaders = await setCookieFromSession(null, agents.sessionSecret)
			return new Response(JSON.stringify({ error: { message: 'Invalid session' } }), {
				status: 401,
				headers: { ...clearHeaders, 'Content-Type': 'application/json' }
			})
		}
	}
	// No session in the body: clear the cookie only. Never call
	// adapter.signOut() here — the adapter client is shared
	// process-wide, and an unauthenticated empty sync must not be
	// able to sign out whoever the shared client currently serves.
	// The response deliberately does not echo the session or tokens.

	sentry.setSession(session)
	const responseHeaders = await setCookieFromSession(session, agents.sessionSecret)
	return new Response(JSON.stringify({ ok: true }), {
		status: 200,
		headers: { ...responseHeaders, 'Content-Type': 'application/json' }
	})
}

/**
 * Handle a hit on the configured logout route (`app.logout`, default `/logout`).
 * Signs the user out server-side, clears the session cookie, and redirects to
 * the login route — so a plain `<a href>` to the declared, configurable
 * `routes.logout` just works, with no per-app endpoint. Mirrors the served
 * `session` route; reuses `setCookieFromSession(null)` to clear the cookie (the
 * same mechanism the session route uses on sign-out).
 *
 * @param {object} event
 * @param {import('kavach').AuthAdapter} adapter
 * @param {import('kavach').Sentry} sentry
 * @returns {Promise<Response>}
 */
/**
 * Serve the adapter's JWKS document at the well-known route.
 * Public by design: keys are public material, and verifiers refetch
 * on unknown kids, so a short positive cache is safe. Adapter errors
 * never leak upstream detail — consumers get a bare 500.
 *
 * @param {import('kavach').AuthAdapter} adapter
 * @param {import('./types').KavachAgents} agents
 * @returns {Promise<Response>}
 */
async function handleJwksRoute(adapter, agents) {
	const logger = agents.logger.getContextLogger({ method: 'handleJwksRoute' })
	const jsonError = (status, message) =>
		new Response(JSON.stringify({ error: { message } }), {
			status,
			headers: { 'Content-Type': 'application/json' }
		})

	if (typeof adapter.jwks !== 'function') {
		return jsonError(404, 'JWKS not available for this adapter')
	}
	try {
		const doc = await adapter.jwks()
		return new Response(JSON.stringify(doc), {
			status: 200,
			headers: {
				'Content-Type': 'application/json',
				'Cache-Control': 'public, max-age=300'
			}
		})
	} catch (error) {
		logger.error({ error, message: 'JWKS fetch failed' })
		return jsonError(500, 'JWKS unavailable')
	}
}

async function handleLogout(event, adapter, sentry, agents = {}) {
	await adapter.signOut()
	sentry.setSession(null)
	const headers = await setCookieFromSession(null, agents.sessionSecret)
	return new Response('', {
		status: 303,
		headers: { ...headers, location: event.url.origin + (sentry.app.login ?? '/') }
	})
}

/**
 * Parse session from cookies
 *
 * @param {object}   event
 * @returns {object} session
 */
async function parseSessionFromCookies(event, secret) {
	try {
		const raw = event.cookies.get('session')
		if (!raw || raw === 'undefined') return null
		let value = raw
		try {
			value = decodeURIComponent(raw)
		} catch {
			// already decoded by the framework; keep raw
		}
		if (value.startsWith(`${SESSION_COOKIE_VERSION}.`)) {
			if (!secret) return null
			const payload = await verifySessionPayload(value, secret)
			return payload && !sessionExpired(payload) ? payload : null
		}
		// Unsigned legacy cookie. Accepted only when no signing secret is
		// configured (see the createKavach warning) — a configured secret
		// means unsigned cookies are forgeries by definition.
		if (secret) return null
		const parsed = JSON.parse(value)
		return parsed && !sessionExpired(parsed) ? parsed : null
	} catch {
		return null
	}
}

/**
 * Send sign in status and session to server
 *
 * @param {import('kavach').Sentry} sentry
 * @param {object} event
 * @param {object} session
 */
async function syncSessionWithServer(agents, event, session = null) {
	const result = await fetch(agents.sentry.app.session, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ event, session })
	})
	return result
}

/**
 * Handle route protection
 *
 * @param {import('kavach').AuthAdapter} adapter
 * @param {import('./types').KavachAgents}     agents
 * @param {object}                             request
 * @returns {Promise<void>}
 */
async function handleRouteProtection(adapter, agents, { event, resolve }) {
	const { sentry } = agents
	const { pathname } = event.url
	event.locals.session = await parseSessionFromCookies(event, agents.sessionSecret)
	sentry.setSession(event.locals.session)

	if (sentry.app.session && pathname.startsWith(sentry.app.session)) {
		return handleSessionSync(event, adapter, sentry, agents)
	}

	if (sentry.app.logout && pathname.startsWith(sentry.app.logout)) {
		return handleLogout(event, adapter, sentry, agents)
	}

	if (sentry.app.jwks && pathname.startsWith(sentry.app.jwks)) {
		return handleJwksRoute(adapter, agents)
	}

	if (agents.dataFn && sentry.app.data && isDataRoute(pathname, sentry.app.data)) {
		const result = sentry.protect(pathname)
		if (result.status !== 200) {
			return new Response(JSON.stringify({ error: { message: MESSAGES.NOT_AUTHENTICATED } }), {
				status: result.status,
				headers: { 'Content-Type': 'application/json' }
			})
		}
		return handleDataRoute(agents, { event }, sentry.app.data, agents.dataFn)
	}

	if (sentry.app.rpc && isRpcRoute(pathname, sentry.app.rpc)) {
		const result = sentry.protect(pathname)
		if (result.status !== 200) {
			return new Response(JSON.stringify({ error: { message: MESSAGES.NOT_AUTHENTICATED } }), {
				status: result.status,
				headers: { 'Content-Type': 'application/json' }
			})
		}
		return handleRpcRoute(agents, { event }, sentry.app.rpc)
	}

	return handleUnauthorizedAccess(agents, { event, resolve })
}
/**
 * Handle auth change
 *
 * @param {import('kavach').AuthAdapter} adapter
 * @param {import('./types').KavachAgents}     agents
 */
function handleAuthChange(adapter, agents) {
	const logger = agents.logger.getContextLogger({ method: 'handleAuthChange' })
	if (RUNNING_ON !== 'browser') return
	// A landing's page stays hidden until the reload as its new session (#55).
	const invalidateAll =
		agents.pendingLanding && typeof document !== 'undefined'
			? revealAfterSync(document.documentElement, agents.invalidateAll)
			: agents.invalidateAll

	// One sync per session CHANGE (#54). A magic-link or OAuth landing fires two
	// events with the same session; each used to POST, so the server's sync ran
	// twice, concurrently. Syncs are chained so they never overlap, and an event
	// carrying the session last synced successfully is skipped. A failed sync is
	// not remembered, so the next event retries it.
	let synced = { key: undefined, result: undefined }
	let chain = Promise.resolve()

	adapter.onAuthChange((event, session) => {
		const run = chain.then(async () => {
			logger.debug({
				message: 'authentication state changed',
				data: { event }
			})
			const key = sessionKey(session)
			if (synced.key !== undefined && synced.key === key) {
				// Already synced — the landing fragment may still be in the URL.
				stripLandingFragment()
				return synced.result
			}

			const result = await syncSessionWithServer(agents, event, session)
			if (result.status === 200) {
				synced = { key, result }
				// Session is the server's now; scrub the tokens from the URL.
				stripLandingFragment()
				invalidateAll()
			}
			return result
		})
		chain = run.catch(() => {})
		return run
	})
}

/**
 * What identifies a session for the sync: its access token (a refresh or another
 * account changes it), `null` when signed out.
 *
 * @param {unknown} session
 * @returns {string | null}
 */
function sessionKey(session) {
	if (session === null || session === undefined) return null
	if (typeof session === 'object' && 'access_token' in session) return String(session.access_token)
	return JSON.stringify(session)
}

/**
 * Handle sign out
 *
 * @param {import('kavach').AuthAdapter} adapter
 * @param {import('./types').KavachAgents}     agents
 * @returns {Promise<void>}
 */
async function handleSignOut(adapter, agents) {
	await adapter.signOut()
	syncSessionWithServer(agents, 'SIGNED_OUT')
	agents.invalidateAll()
	authStatus.set(null)
}

/**
 * Check if request is for a data route
 *
 * @param {string} pathname
 * @param {string|string[]|undefined} dataRoute
 * @returns {boolean}
 */
function isDataRoute(pathname, dataRoute) {
	if (!dataRoute) return false
	const routes = Array.isArray(dataRoute) ? dataRoute : [dataRoute]
	return routes.some((route) => pathname.startsWith(route))
}

/**
 * Check if request is for an RPC route
 *
 * @param {string} pathname
 * @param {string|string[]|undefined} rpcRoute
 * @returns {boolean}
 */
function isRpcRoute(pathname, rpcRoute) {
	if (!rpcRoute) return false
	const routes = Array.isArray(rpcRoute) ? rpcRoute : [rpcRoute]
	return routes.some((route) => pathname.startsWith(route))
}

/**
 * Extract entity from data route path
 *
 * @param {string} pathname
 * @param {string} baseRoute
 * @returns {string}
 */
function getEntityFromPath(pathname, baseRoute) {
	const entity = pathname.slice(baseRoute.length)
	return entity.startsWith('/') ? entity.slice(1) : entity
}

/**
 * Handle data routes - CRUD operations
 *
 * @param {import('./types').KavachAgents} agents
 * @param {object} request
 * @param {string|string[]|undefined} dataRoute
 * @param {Function} dataFn
 * @returns {Promise<Response>}
 */
async function handleDataRoute(agents, { event }, dataRoute, dataFn) {
	const { pathname, searchParams } = event.url
	const raw = getEntityFromPath(pathname, dataRoute)

	if (!dataFn) {
		return new Response(JSON.stringify({ error: { message: MESSAGES.DATA_NOT_SUPPORTED } }), {
			status: 501,
			headers: { 'Content-Type': 'application/json' }
		})
	}

	// Parse schema-qualified paths: 'core/teams' → schema='core', entity='teams'
	const parts = raw.split('/')
	const schema = parts.length > 1 ? parts[0] : undefined
	const entity = parts.length > 1 ? parts.slice(1).join('/') : raw

	const actions = dataFn(schema, event.locals.session)
	if (!actions) {
		return new Response(JSON.stringify({ error: { message: MESSAGES.DATA_NOT_SUPPORTED } }), {
			status: 501,
			headers: { 'Content-Type': 'application/json' }
		})
	}

	const method = event.request.method
	const RESERVED = [':select', ':order', ':limit', ':offset', ':count']

	try {
		let result

		if (method === 'GET') {
			const body = Object.fromEntries(searchParams.entries())
			const filter = Object.fromEntries(Object.entries(body).filter(([k]) => !RESERVED.includes(k)))
			result = await actions.get(entity, {
				columns: body[':select'],
				order: body[':order'],
				limit: body[':limit'] ? Number(body[':limit']) : undefined,
				offset: body[':offset'] ? Number(body[':offset']) : undefined,
				count: body[':count'],
				filter
			})
		} else {
			const body = await event.request.json()
			const lowerMethod = method.toLowerCase()
			result = await actions[lowerMethod](entity, body)
		}

		const { data, error, count, status } = result

		if (error) {
			return new Response(JSON.stringify({ error: sanitizeError(error) }), {
				status: status || 500,
				headers: { 'Content-Type': 'application/json' }
			})
		}

		const response = count !== undefined ? { data, count } : { data }
		return new Response(JSON.stringify(response), {
			status: 200,
			headers: { 'Content-Type': 'application/json' }
		})
	} catch (err) {
		return new Response(JSON.stringify({ error: sanitizeError(err) }), {
			status: 500,
			headers: { 'Content-Type': 'application/json' }
		})
	}
}

/**
 * Handle RPC routes
 *
 * @param {import('./types').KavachAgents} agents
 * @param {object} request
 * @param {string|string[]|undefined} rpcRoute
 * @returns {Promise<Response>}
 */
async function handleRpcRoute(agents, { event }, _rpcRoute) {
	if (!agents.sentry.rpc) {
		return new Response(JSON.stringify({ error: { message: MESSAGES.RPC_NOT_SUPPORTED } }), {
			status: 501,
			headers: { 'Content-Type': 'application/json' }
		})
	}

	const rpc = agents.sentry.rpc
	if (!rpc) {
		return new Response(JSON.stringify({ error: { message: MESSAGES.RPC_NOT_SUPPORTED } }), {
			status: 501,
			headers: { 'Content-Type': 'application/json' }
		})
	}

	try {
		const body = await event.request.json()
		const { procedure, payload } = body
		const result = await rpc(procedure, payload)

		const { data, error, status } = result

		if (error) {
			return new Response(JSON.stringify({ error: sanitizeError(error) }), {
				status: status || 500,
				headers: { 'Content-Type': 'application/json' }
			})
		}

		return new Response(JSON.stringify({ data }), {
			status: 200,
			headers: { 'Content-Type': 'application/json' }
		})
	} catch (err) {
		return new Response(JSON.stringify({ error: sanitizeError(err) }), {
			status: 500,
			headers: { 'Content-Type': 'application/json' }
		})
	}
}

// ─── SvelteKit data route handlers ──────────────────────────────────────────

const DATA_RESERVED = [':select', ':order', ':limit', ':offset', ':count']

function getRouteActions(locals, slug) {
	const parts = (slug ?? '').split('/')
	const schema = parts.length > 1 ? parts[0] : undefined
	const entity = parts.length > 1 ? parts.slice(1).join('/') : slug
	const actions = locals.kavach?.actions?.(schema)
	return { entity, actions }
}

function jsonResponse(body, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json' }
	})
}

export async function GET({ params, url, locals }) {
	if (!locals.session) return jsonResponse({ error: { message: MESSAGES.NOT_AUTHENTICATED } }, 401)
	const { entity, actions } = getRouteActions(locals, params.slug)
	if (!actions) return jsonResponse({ error: { message: MESSAGES.DATA_NOT_SUPPORTED } }, 501)
	const body = Object.fromEntries(url.searchParams.entries())
	const filter = Object.fromEntries(
		Object.entries(body).filter(([k]) => !DATA_RESERVED.includes(k))
	)
	try {
		const { data, error, count, status } = await actions.get(entity, {
			columns: body[':select'],
			order: body[':order'],
			limit: body[':limit'] ? Number(body[':limit']) : undefined,
			offset: body[':offset'] ? Number(body[':offset']) : undefined,
			count: body[':count'],
			filter
		})
		if (error) return jsonResponse({ error: sanitizeError(error) }, status || 500)
		return jsonResponse(count !== undefined ? { data, count } : { data })
	} catch (err) {
		return jsonResponse({ error: sanitizeError(err) }, 500)
	}
}

export async function POST({ params, request, locals }) {
	if (!locals.session) return jsonResponse({ error: { message: MESSAGES.NOT_AUTHENTICATED } }, 401)
	const { entity, actions } = getRouteActions(locals, params.slug)
	if (!actions) return jsonResponse({ error: { message: MESSAGES.DATA_NOT_SUPPORTED } }, 501)
	try {
		const body = await request.json()
		const { data, error, status } = await actions.post(entity, body)
		if (error) return jsonResponse({ error: sanitizeError(error) }, status || 500)
		return jsonResponse({ data })
	} catch (err) {
		return jsonResponse({ error: sanitizeError(err) }, 500)
	}
}

export async function PUT({ params, request, locals }) {
	if (!locals.session) return jsonResponse({ error: { message: MESSAGES.NOT_AUTHENTICATED } }, 401)
	const { entity, actions } = getRouteActions(locals, params.slug)
	if (!actions) return jsonResponse({ error: { message: MESSAGES.DATA_NOT_SUPPORTED } }, 501)
	try {
		const body = await request.json()
		const { data, error, status } = await actions.put(entity, body)
		if (error) return jsonResponse({ error: sanitizeError(error) }, status || 500)
		return jsonResponse({ data })
	} catch (err) {
		return jsonResponse({ error: sanitizeError(err) }, 500)
	}
}

export async function PATCH({ params, request, locals }) {
	if (!locals.session) return jsonResponse({ error: { message: MESSAGES.NOT_AUTHENTICATED } }, 401)
	const { entity, actions } = getRouteActions(locals, params.slug)
	if (!actions) return jsonResponse({ error: { message: MESSAGES.DATA_NOT_SUPPORTED } }, 501)
	try {
		const body = await request.json()
		const { data, error, status } = await actions.patch(entity, body)
		if (error) return jsonResponse({ error: sanitizeError(error) }, status || 500)
		return jsonResponse({ data })
	} catch (err) {
		return jsonResponse({ error: sanitizeError(err) }, 500)
	}
}

export async function DELETE({ params, request, locals }) {
	if (!locals.session) return jsonResponse({ error: { message: MESSAGES.NOT_AUTHENTICATED } }, 401)
	const { entity, actions } = getRouteActions(locals, params.slug)
	if (!actions) return jsonResponse({ error: { message: MESSAGES.DATA_NOT_SUPPORTED } }, 501)
	try {
		const body = await request.json()
		const { data, error, status } = await actions.delete(entity, body)
		if (error) return jsonResponse({ error: sanitizeError(error) }, status || 500)
		return jsonResponse({ data })
	} catch (err) {
		return jsonResponse({ error: sanitizeError(err) }, 500)
	}
}

// ─────────────────────────────────────────────────────────────────────────────

function getAgents(options) {
	const logger = options.logger ?? zeroLogger
	const sentryOptions = {
		...options,
		app: {
			...options.app,
			data: options.app?.data ?? options.dataRoute,
			rpc: options.app?.rpc ?? options.rpcRoute,
			logout: options.app?.logout ?? options.logoutRoute
		}
	}
	const kavachLogger = logger.getContextLogger({
		package: '@kavach/svelte',
		module: 'kavach'
	})
	const sessionSecret =
		options.sessionSecret ?? globalThis.process?.env?.KAVACH_SESSION_SECRET ?? null
	if (!sessionSecret) {
		kavachLogger?.warn?.({
			message:
				'kavach: session cookie is UNSIGNED — anyone can forge a session (including user.role). Set KAVACH_SESSION_SECRET or options.sessionSecret.'
		})
	}
	const envBypass = ['1', 'true'].includes(globalThis.process?.env?.KAVACH_SENTRY_BYPASS ?? '')
	const sentryBypass =
		(options.sentryBypass === true || envBypass) &&
		globalThis.process?.env?.NODE_ENV !== 'production'
	if (sentryBypass) {
		kavachLogger?.warn?.({
			message:
				'kavach: sentry bypass ENABLED — route protection is off (dev/e2e only). Never enable with NODE_ENV=production.'
		})
	}
	const sentry = createSentry(sentryOptions)
	if (sentryBypass) sentry.protect = () => ({ status: 200 })
	return {
		logger: kavachLogger,
		sentry,
		sentryBypass,
		invalidateAll: options.invalidateAll ?? pass,
		// The landing guard (#55) is on unless an app opts out.
		pendingLanding: options.pendingLanding !== false,
		onSessionSync: options.onSessionSync,
		sessionSecret,
		dataFn: options.data
	}
}

/**
 * Create Kavach instance
 *
 * @param {import('kavach').AuthAdapter} adapter
 * @param {object} options
 * @returns {{
 *   signIn: (credentials: import('kavach').AuthCredentials) => Promise<import('kavach').AuthResult>,
 *   signUp: (credentials: import('kavach').AuthCredentials) => Promise<import('kavach').AuthResult>,
 *   signOut: () => Promise<void>,
 *   onAuthChange: (url?: unknown) => void,
 *   handle: (request: { event: unknown; resolve: (event: unknown) => Promise<Response> }) => Promise<Response>,
 *   configure: (options?: { invalidateAll?: () => Promise<void>; logger?: unknown; onSessionSync?: (session: object, event: string) => unknown }) => void,
 *   actions: (schema?: import('./types').Schema) => import('./types').ServerActions | undefined,
 *   getCachedLogins: () => unknown,
 *   removeCachedLogin: (email: string) => void,
 *   clearCachedLogins: () => void
 * }} kavach
 */
export function createKavach(adapter, options = {}) {
	const { page } = options
	const agents = getAgents(options)
	//
	// const agents = {
	// 	logger: logger.getContextLogger({
	// 		package: '@kavach/svelte',
	// 		module: 'kavach'
	// 	}),
	// 	sentry: createSentry(options),
	// 	invalidateAll: options.invalidateAll ?? pass
	// }

	if (page && RUNNING_ON === 'browser') {
		page.subscribe(({ url }) => {
			handleAuthUrlError(adapter, agents, url)
		})
	}

	return {
		signIn: (credentials) => handleSignIn(adapter, agents, credentials),
		signUp: (credentials) => handleSignUp(adapter, agents, credentials),
		signOut: () => handleSignOut(adapter, agents),
		onAuthChange: () => handleAuthChange(adapter, agents),
		handle: (request) => handleRouteProtection(adapter, agents, request),
		configure: ({ invalidateAll: inv, logger: log, onSessionSync: onSync, sessionSecret } = {}) => {
			if (inv) agents.invalidateAll = inv
			if (log) agents.logger = log
			if (onSync) agents.onSessionSync = onSync
			if (sessionSecret) agents.sessionSecret = sessionSecret
		},
		actions: (schema) => options.data?.(schema),
		getCachedLogins: () => loginCache.get(),
		removeCachedLogin: (email) => loginCache.remove(email),
		clearCachedLogins: () => loginCache.clear()
	}
}
