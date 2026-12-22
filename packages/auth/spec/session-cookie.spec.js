import { describe, expect, it, vi } from 'vitest'
import { createKavach, setCookieFromSession } from '../src/kavach'

/**
 * @vitest-environment node
 */
/* global Response */

const logger = {
	info: vi.fn(),
	debug: vi.fn(),
	error: vi.fn(),
	warn: vi.fn(),
	getContextLogger: vi.fn().mockReturnThis()
}

const SECRET = 'test-session-secret'

function mockEvent({ pathname = '/', method = 'GET', cookie = null, body = null } = {}) {
	return {
		url: new URL(`http://localhost${pathname}`),
		request: {
			method,
			headers: {
				get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json' : null)
			},
			json: () => Promise.resolve(body ?? {})
		},
		cookies: { get: (name) => (name === 'session' ? cookie : null) },
		locals: {}
	}
}

function mockAdapter() {
	return {
		signIn: vi.fn(),
		signUp: vi.fn(),
		signOut: vi.fn().mockResolvedValue(undefined),
		synchronize: vi.fn().mockResolvedValue({
			data: {
				session: {
					access_token: 'tok',
					refresh_token: 'ref',
					expires_in: 3600,
					user: { id: 'u1', email: 'a@b.c', role: 'user' }
				}
			},
			error: null
		}),
		onAuthChange: vi.fn()
	}
}

async function syncAndGetCookie(kavach) {
	const res = await kavach.handle({
		event: mockEvent({
			pathname: '/auth/session',
			method: 'POST',
			body: { session: { access_token: 'tok' } }
		}),
		resolve: vi.fn()
	})
	const setCookie = res.headers.get('set-cookie') ?? ''
	return setCookie.split(';')[0].split('=').slice(1).join('=')
}

describe('signed session cookie', () => {
	it('sync mints a v1 signed cookie that round-trips the session', async () => {
		const kavach = createKavach(mockAdapter(), {
			app: {},
			rules: [],
			logger,
			sessionSecret: SECRET
		})
		const value = await syncAndGetCookie(kavach)
		expect(decodeURIComponent(value)).toMatch(/^v1\./)

		const event = mockEvent({ cookie: value })
		const resolve = vi.fn(() => Promise.resolve(new Response('ok', { status: 200 })))
		await kavach.handle({ event, resolve })
		expect(resolve).toHaveBeenCalled()
		expect(event.locals.session?.user?.role).toBe('user')
	})

	it('rejects a forged unsigned admin cookie when a secret is configured', async () => {
		const kavach = createKavach(mockAdapter(), {
			app: {},
			rules: [],
			logger,
			sessionSecret: SECRET
		})
		const forged = encodeURIComponent(
			JSON.stringify({ access_token: 'x', user: { id: 'evil', role: 'admin' } })
		)
		const event = mockEvent({ cookie: forged })
		const resolve = vi.fn(() => Promise.resolve(new Response('ok', { status: 200 })))
		const res = await kavach.handle({ event, resolve })

		expect(event.locals.session).toBeNull()
		expect(res.status).not.toBe(200)
	})

	it('rejects a tampered signed payload', async () => {
		const headers = await setCookieFromSession(
			{ access_token: 't', refresh_token: 'r', expires_in: 3600, user: { id: 'u1', role: 'user' } },
			SECRET
		)
		const value = decodeURIComponent(
			headers['Set-Cookie'][0].split(';')[0].split('=').slice(1).join('=')
		)
		const [prefix, payloadB64, sig] = value.split('.')
		const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString())
		payload.user.role = 'admin'
		const tampered = `${prefix}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${sig}`

		const kavach = createKavach(mockAdapter(), {
			app: {},
			rules: [],
			logger,
			sessionSecret: SECRET
		})
		const event = mockEvent({ cookie: encodeURIComponent(tampered) })
		await kavach.handle({ event, resolve: vi.fn(() => Promise.resolve(new Response('ok'))) })
		expect(event.locals.session).toBeNull()
	})

	it('rejects an expired signed cookie', async () => {
		const headers = await setCookieFromSession(
			{ access_token: 't', refresh_token: 'r', expires_in: -10, user: { id: 'u1', role: 'user' } },
			SECRET
		)
		const value = headers['Set-Cookie'][0].split(';')[0].split('=').slice(1).join('=')
		const kavach = createKavach(mockAdapter(), {
			app: {},
			rules: [],
			logger,
			sessionSecret: SECRET
		})
		const event = mockEvent({ cookie: value })
		await kavach.handle({ event, resolve: vi.fn(() => Promise.resolve(new Response('ok'))) })
		expect(event.locals.session).toBeNull()
	})

	it('malformed cookie yields an anonymous session, not a crash', async () => {
		const kavach = createKavach(mockAdapter(), {
			app: {},
			rules: [],
			logger,
			sessionSecret: SECRET
		})
		const event = mockEvent({ cookie: 'not-json{{{' })
		const res = await kavach.handle({
			event,
			resolve: vi.fn(() => Promise.resolve(new Response('ok')))
		})
		expect(event.locals.session).toBeNull()
		expect(res.status).not.toBe(500)
	})
})
