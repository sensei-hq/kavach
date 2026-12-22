import { describe, expect, it, vi } from 'vitest'
import { createKavach } from '../src/kavach'

const logger = {
	info: vi.fn(),
	debug: vi.fn(),
	error: vi.fn(),
	warn: vi.fn(),
	getContextLogger: vi.fn().mockReturnThis()
}

const JWKS_DOC = { keys: [{ kty: 'EC', kid: 'test-1', alg: 'ES256' }] }

function mockEvent(pathname) {
	return {
		url: new URL(`http://localhost${pathname}`),
		request: { method: 'GET' },
		cookies: { get: () => null },
		locals: {}
	}
}

function baseAdapter(extra = {}) {
	return {
		signIn: vi.fn(),
		signUp: vi.fn(),
		signOut: vi.fn(),
		synchronize: vi.fn(),
		onAuthChange: vi.fn(),
		...extra
	}
}

describe('JWKS endpoint', () => {
	it('serves the adapter JWKS document at the default well-known path', async () => {
		const adapter = baseAdapter({ jwks: vi.fn().mockResolvedValue(JWKS_DOC) })
		const kavach = createKavach(adapter, { app: {}, rules: [], logger })
		const resolve = vi.fn()

		const result = await kavach.handle({ event: mockEvent('/.well-known/jwks.json'), resolve })

		expect(result.status).toBe(200)
		expect(JSON.parse(await result.text())).toEqual(JWKS_DOC)
		expect(result.headers.get('cache-control')).toContain('max-age=300')
		expect(resolve).not.toHaveBeenCalled()
	})

	it('404s when the adapter provides no JWKS', async () => {
		const kavach = createKavach(baseAdapter(), { app: {}, rules: [], logger })
		const result = await kavach.handle({
			event: mockEvent('/.well-known/jwks.json'),
			resolve: vi.fn()
		})

		expect(result.status).toBe(404)
	})

	it('500s (without leaking detail) when the adapter JWKS fetch fails', async () => {
		const adapter = baseAdapter({
			jwks: vi.fn().mockRejectedValue(new Error('upstream secret detail'))
		})
		const kavach = createKavach(adapter, { app: {}, rules: [], logger })

		const result = await kavach.handle({
			event: mockEvent('/.well-known/jwks.json'),
			resolve: vi.fn()
		})

		expect(result.status).toBe(500)
		expect(await result.text()).not.toContain('upstream secret detail')
	})

	it('does not serve JWKS when the route is disabled in app config', async () => {
		const adapter = baseAdapter({ jwks: vi.fn().mockResolvedValue(JWKS_DOC) })
		const kavach = createKavach(adapter, { app: { jwks: null }, rules: [], logger })

		const result = await kavach.handle({
			event: mockEvent('/.well-known/jwks.json'),
			resolve: vi.fn()
		})

		expect(result.status).not.toBe(200)
		expect(adapter.jwks).not.toHaveBeenCalled()
	})
})
