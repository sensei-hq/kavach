import { afterEach, describe, expect, it, vi } from 'vitest'
import { SupabaseAuthAdapter } from '../src/adapter'

/**
 * @vitest-environment node
 */

const DOC = { keys: [{ kty: 'EC', kid: 'k1', alg: 'ES256' }] }
const DOC2 = { keys: [{ kty: 'EC', kid: 'k2', alg: 'ES256' }] }

function fakeClient() {
	return { supabaseUrl: 'https://proj.supabase.co' }
}

function okResponse(doc) {
	return { ok: true, status: 200, json: () => Promise.resolve(doc) }
}

describe('SupabaseAuthAdapter.jwks', () => {
	afterEach(() => {
		vi.restoreAllMocks()
		vi.unstubAllGlobals()
	})

	it('fetches the project JWKS from the client supabaseUrl', async () => {
		const fetchMock = vi.fn().mockResolvedValue(okResponse(DOC))
		vi.stubGlobal('fetch', fetchMock)
		const adapter = new SupabaseAuthAdapter(fakeClient())

		await expect(adapter.jwks()).resolves.toEqual(DOC)
		expect(fetchMock).toHaveBeenCalledWith(
			'https://proj.supabase.co/auth/v1/.well-known/jwks.json',
			expect.anything()
		)
	})

	it('caches within the TTL and refetches after it', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(okResponse(DOC))
			.mockResolvedValueOnce(okResponse(DOC2))
		vi.stubGlobal('fetch', fetchMock)
		const adapter = new SupabaseAuthAdapter(fakeClient())
		const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)

		await adapter.jwks()
		await adapter.jwks()
		expect(fetchMock).toHaveBeenCalledTimes(1)

		now.mockReturnValue(1_000_000 + 301_000)
		await expect(adapter.jwks()).resolves.toEqual(DOC2)
		expect(fetchMock).toHaveBeenCalledTimes(2)
	})

	it('serves the stale cache when a refetch fails', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(okResponse(DOC))
			.mockRejectedValueOnce(new Error('down'))
		vi.stubGlobal('fetch', fetchMock)
		const adapter = new SupabaseAuthAdapter(fakeClient())
		const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)

		await adapter.jwks()
		now.mockReturnValue(1_000_000 + 301_000)
		await expect(adapter.jwks()).resolves.toEqual(DOC)
	})

	it('throws when there is no cache and the fetch fails', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue({ ok: false, status: 503, json: () => Promise.resolve({}) })
		)
		const adapter = new SupabaseAuthAdapter(fakeClient())

		await expect(adapter.jwks()).rejects.toThrow()
	})
})

describe('jwks() hardening', () => {
	afterEach(() => {
		vi.restoreAllMocks()
		vi.unstubAllGlobals()
	})

	it('rejects a non-https, non-loopback base URL without fetching', async () => {
		const fetchMock = vi.fn().mockResolvedValue(okResponse(DOC))
		vi.stubGlobal('fetch', fetchMock)
		const adapter = new SupabaseAuthAdapter({ supabaseUrl: 'http://proj.example.com' })
		await expect(adapter.jwks()).rejects.toThrow(/https/)
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('rejects a response that is not a JWKS document', async () => {
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okResponse({ nope: true })))
		const adapter = new SupabaseAuthAdapter(fakeClient())
		await expect(adapter.jwks()).rejects.toThrow(/not a JWKS document/)
	})

	it('stops serving a stale cache older than 24h on fetch failure', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(okResponse(DOC))
			.mockRejectedValueOnce(new Error('down'))
		vi.stubGlobal('fetch', fetchMock)
		const adapter = new SupabaseAuthAdapter(fakeClient())
		const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
		await expect(adapter.jwks()).resolves.toEqual(DOC)
		now.mockReturnValue(1_000_000 + 25 * 60 * 60_000)
		await expect(adapter.jwks()).rejects.toThrow('down')
	})
})
