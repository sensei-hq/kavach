import { AuthApiError } from '@supabase/supabase-js'
import {
	urlHashToParams,
	type AuthAdapter,
	type AuthCallback,
	type AuthResult,
	BaseAdapter
} from 'kavach'
import { defaultOrigin } from './constants.js'
import { pick, omit } from 'ramda'

/**
 * Module-level transformResult kept for canonical mapping and reuse.
 * Concrete adapter also exposes an instance method that delegates to this function.
 */
export function transformResult(
	result: { data?: unknown; error?: { status?: number; name?: string; message?: string } },
	creds: Record<string, unknown>
): AuthResult {
	let message = ''
	const credentials = omit(['password'], creds)

	if (result?.error) {
		// Never surface the provider's raw message/status/code: distinct
		// strings ("email not confirmed" vs "invalid login credentials")
		// are a user-enumeration oracle. Credential failures collapse to
		// one generic message; everything else to a generic retry prompt.
		const isCredentialError =
			result.error instanceof AuthApiError && [400, 401, 422].includes(result.error.status)
		message = isCredentialError ? 'Invalid credentials.' : 'Server error. Try again later.'
		return {
			type: 'error',
			error: { message },
			message
		}
	} else if (credentials.provider === 'magic') {
		message = `Magic link has been sent to "${credentials.email}".`
		return { type: 'info', data: result?.data, credentials, message }
	}
	return { type: 'success', data: result?.data, credentials }
}

/**
 * Validate a caller-supplied redirect target. Relative (same-origin)
 * targets pass through; absolute targets must be https (or http to a
 * loopback host for local development). Anything else — javascript:,
 * data:, protocol-relative, backslash tricks — falls back.
 */
function safeRedirectTo(target: unknown, fallback: string): string {
	if (typeof target !== 'string' || !target) return fallback
	if (/[\u0000-\u0020\\]/.test(target)) return fallback
	try {
		const url = new URL(target, 'http://kavach.invalid')
		if (url.origin === 'http://kavach.invalid') return target
		if (url.protocol === 'https:') return target
		if (
			url.protocol === 'http:' &&
			(url.hostname === 'localhost' || url.hostname === '127.0.0.1')
		) {
			return target
		}
	} catch {
		// fall through to the safe fallback
	}
	return fallback
}

export function parseUrlError(url: string | { hash?: string } | undefined) {
	const urlString = typeof url === 'string' ? url : (url?.hash ?? '')
	const result = urlHashToParams(urlString)
	if (result && result.error) {
		// Normalize status as a string and make the error name human-friendly.
		// The provider's free-text description is NOT surfaced — it varies
		// per failure reason and acts as an enumeration oracle in the UI.
		return {
			type: 'error' as const,
			status: result.error_code ? String(result.error_code) : undefined,
			name:
				typeof result.error === 'string'
					? (result.error as string).replace(/_/g, ' ').toLowerCase()
					: result.error,
			message: 'Authentication failed. Please try signing in again.'
		}
	}
	return null
}

/**
 * SupabaseAuthAdapter - class-based adapter implementing AuthAdapter.
 * Extends BaseAdapter to reuse standard helpers.
 */
/** How long a fetched JWKS document is served from cache. */
const JWKS_TTL_MS = 300_000

/** Beyond this age a stale JWKS copy is no longer served on fetch failure. */
const JWKS_MAX_STALE_MS = 24 * 60 * 60_000

export class SupabaseAuthAdapter extends BaseAdapter implements AuthAdapter {
	constructor(client: any, options?: any) {
		// @ts-ignore - BaseAdapter constructor accepts (client, options)
		super(client, options)
	}

	// Delegate to module-level transform for canonical behavior
	protected transformResult(
		result: { data?: unknown; error?: { status?: number; name?: string; message?: string } },
		creds: Record<string, unknown> = {}
	): AuthResult {
		return transformResult(result, creds)
	}

	private getAuthMode(credentials: Record<string, unknown>): 'magic' | 'password' | 'oauth' {
		const { password, provider } = credentials
		if (provider === 'magic') return 'magic'
		if (password) return 'password'
		return 'oauth'
	}

	public async signIn(credentials: Record<string, unknown>): Promise<AuthResult> {
		const client = this.client
		const { email, phone, password, provider, scopes = [] } = credentials
		const redirectTo = safeRedirectTo(credentials.redirectTo, defaultOrigin)
		let creds: Record<string, unknown> | null = null
		const signInActions = {
			magic: async () => {
				creds = { email, options: { emailRedirectTo: redirectTo } }
				const result = await client.auth.signInWithOtp(creds)
				return result
			},
			password: async () => {
				creds = email ? { email, password } : { phone, password }
				const result = await client.auth.signInWithPassword(creds)
				return result
			},
			oauth: async () => {
				const safeScopes = (Array.isArray(scopes) ? scopes : [])
					.filter((s) => typeof s === 'string' && /^[a-zA-Z0-9_:.\-]+$/.test(s))
					.join(' ')
				creds = { provider, options: { scopes: safeScopes, redirectTo } }
				const result = await client.auth.signInWithOAuth(creds)
				return result
			}
		}
		const mode = this.getAuthMode(credentials)
		const result = await signInActions[mode]()

		return this.transformResult(result, { ...(creds ?? {}), provider })
	}

	public async signUp(credentials: Record<string, unknown>): Promise<AuthResult> {
		const client = this.client
		const result = await client.auth.signUp(
			pick(['email', 'password'], credentials) as Record<string, unknown>
		)
		return this.transformResult(result, credentials)
	}

	public async signOut(): Promise<unknown> {
		return this.client.auth.signOut()
	}

	public async synchronize(session: unknown): Promise<AuthResult> {
		// Only the two token strings are forwarded to setSession; the
		// rest of the client-supplied object (forged user/role fields,
		// provider_token, …) never reaches the provider session.
		const s = (session ?? {}) as Record<string, unknown>
		const tokens = {
			access_token: typeof s.access_token === 'string' ? s.access_token : undefined,
			refresh_token: typeof s.refresh_token === 'string' ? s.refresh_token : undefined
		}
		if (!tokens.access_token || !tokens.refresh_token) {
			return {
				type: 'error',
				error: { message: 'Invalid session' },
				message: 'Invalid session'
			}
		}
		try {
			const result = await this.client.auth.setSession(tokens)
			return this.transformResult(result, {})
		} catch {
			return {
				type: 'error',
				error: { message: 'Invalid session' },
				message: 'Invalid session'
			}
		}
	}

	public onAuthChange(callback: AuthCallback): () => void {
		// Use BaseAdapter helper to adapt the provider subscription API
		return this.handleSubscription((cb) => {
			// supabase client returns { data: { subscription } } from onAuthStateChange
			return this.client.auth.onAuthStateChange((event: string, session: unknown) =>
				cb(event, session)
			)
		}, callback)
	}

	public parseUrlError(url: string | { hash?: string } | undefined): AuthResult | null {
		return parseUrlError(url)
	}

	/**
	 * The project's JWKS document, fetched from the Supabase URL and
	 * cached for five minutes. A failed refetch serves the stale copy
	 * when one exists — rotated-out kids linger briefly, and verifiers
	 * refetch through kavach on unknown kids anyway.
	 */
	public async jwks(): Promise<unknown> {
		const now = Date.now()
		if (this.jwksCache && now < this.jwksCache.expiresAt) {
			return this.jwksCache.doc
		}
		const base = String(this.options?.jwksUrl ?? this.client?.supabaseUrl ?? '').replace(/\/$/, '')
		// The JWKS URL decides which keys every verifier trusts — pin it
		// to https (loopback http for local development only).
		let baseUrl: URL
		try {
			baseUrl = new URL(base)
		} catch {
			throw new Error('JWKS URL is not a valid URL')
		}
		const isLoopback = ['localhost', '127.0.0.1'].includes(baseUrl.hostname)
		if (baseUrl.protocol !== 'https:' && !(baseUrl.protocol === 'http:' && isLoopback)) {
			throw new Error('JWKS URL must be https (or http to a loopback host)')
		}
		try {
			const res = await fetch(`${base}/auth/v1/.well-known/jwks.json`, {
				headers: { accept: 'application/json' },
				signal: AbortSignal.timeout?.(5000)
			})
			if (!res.ok) throw new Error(`JWKS fetch failed: ${res.status}`)
			const doc = (await res.json()) as { keys?: unknown }
			if (!doc || typeof doc !== 'object' || !Array.isArray(doc.keys)) {
				throw new Error('JWKS response is not a JWKS document')
			}
			this.jwksCache = { doc, expiresAt: now + JWKS_TTL_MS, fetchedAt: now }
			return doc
		} catch (error) {
			if (this.jwksCache && now - this.jwksCache.fetchedAt <= JWKS_MAX_STALE_MS) {
				return this.jwksCache.doc
			}
			throw error
		}
	}

	private jwksCache?: { doc: unknown; expiresAt: number; fetchedAt: number }

	declare public capabilities?: string[]
}

/**
 * Factory exported for consumers: returns an instance of SupabaseAuthAdapter.
 * Consumers should prefer instantiating the class directly if they need to extend it.
 */
export function getAdapter(client: any): SupabaseAuthAdapter {
	return new SupabaseAuthAdapter(client)
}
