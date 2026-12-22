import {
	signInWithEmailAndPassword,
	signInWithPopup,
	sendSignInLinkToEmail,
	createUserWithEmailAndPassword,
	signOut,
	onAuthStateChanged,
	GoogleAuthProvider,
	GithubAuthProvider,
	TwitterAuthProvider,
	FacebookAuthProvider,
	OAuthProvider
} from 'firebase/auth'
import { omit } from 'ramda'
import { BaseAdapter } from 'kavach'
import type { AuthAdapter, AuthCallback, AuthResult } from 'kavach'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const authProviders: Record<string, () => any> = {
	google: () => new GoogleAuthProvider(),
	github: () => new GithubAuthProvider(),
	twitter: () => new TwitterAuthProvider(),
	facebook: () => new FacebookAuthProvider(),
	apple: () => new OAuthProvider('apple.com'),
	microsoft: () => new OAuthProvider('microsoft.com'),
	yahoo: () => new OAuthProvider('yahoo.com')
}

/**
 * Normalizes provider results into the shapes expected by the tests.
 *
 * Note: The exported function is used directly in tests; the adapter class
 * will delegate to it by overriding `transformResult`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function transformResult(result: any, credentials: Record<string, unknown>) {
	// Ensure credentials object exists and strip sensitive fields
	const creds = omit(['password'], credentials || {})

	// Error case: NEVER surface the provider's message or code. Firebase
	// distinguishes auth/user-not-found, auth/wrong-password and
	// auth/email-already-in-use — each is a user-enumeration oracle.
	// Credential-flavored codes collapse to one generic message,
	// everything else to a generic retry prompt (the Supabase policy).
	if (result && (result.error || (result.message && result.code))) {
		const code = result.error?.code ?? result.error?.name ?? result.code
		// Client-side configuration errors (raised by this adapter, not the
		// provider) carry no enumeration risk — pass them through verbatim.
		const PASSTHROUGH_CODES = new Set(['auth/unsupported-provider', 'auth/passkey-not-supported'])
		if (typeof code === 'string' && PASSTHROUGH_CODES.has(code)) {
			const message = result.error?.message ?? result.message ?? 'An error occurred'
			return { type: 'error', error: { message, code }, message }
		}
		const CREDENTIAL_CODES = new Set([
			'auth/invalid-credential',
			'auth/wrong-password',
			'auth/user-not-found',
			'auth/invalid-email',
			'auth/user-disabled',
			'auth/too-many-requests'
		])
		const message =
			typeof code === 'string' && CREDENTIAL_CODES.has(code)
				? 'Invalid credentials.'
				: 'Server error. Try again later.'
		return {
			type: 'error',
			error: { message },
			message
		}
	}

	// Magic link flows are informational and should return type 'info'
	if (creds.provider === 'magic') {
		const message = `Magic link has been sent to "${creds.email}".`
		return {
			type: 'info',
			data: result?.data ?? null,
			credentials: creds,
			message
		}
	}

	// Success mapping: include credentials (with password removed) as tests expect
	if (result && 'data' in result) {
		return {
			type: 'success',
			data: result.data ?? null,
			credentials: creds
		}
	}

	// Fallback: if raw value provided, treat as success data
	return {
		type: 'success',
		data: result ?? null,
		credentials: creds
	}
}

/**
 * Determine auth mode from provided credentials.
 */
export function getAuthMode(
	credentials: Record<string, unknown>
): 'magic' | 'password' | 'oauth' | 'passkey' {
	if (credentials.mode === 'passkey') return 'passkey'
	const { password, provider } = credentials
	if (provider === 'magic') return 'magic'
	if (password) return 'password'
	return 'oauth'
}

/**
 * Parse URL-like input for OAuth error parameters.
 *
 * Tests expect a simple object { code, message } (or null).
 */
export function parseUrlError(url: string | { search?: string } | undefined): AuthResult | null {
	try {
		const search = typeof url === 'string' ? url : (url?.search ?? '')
		const params = new URLSearchParams(search)
		const errorCode = params.get('error')
		if (errorCode) {
			// The URL's error_description is provider free-text and varies
			// per failure reason — never surface it (enumeration oracle).
			return {
				type: 'error',
				code: errorCode,
				message: 'Authentication failed. Please try signing in again.'
			}
		}
	} catch {
		// ignore parse errors and return null to match tests
	}
	return null
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export class FirebaseAuthAdapter extends BaseAdapter implements AuthAdapter {
	constructor(auth: any, options?: any) {
		super(auth, options)
		this.capabilities = ['passkey']
	}

	// Ensure the adapter uses the exported normalizer so class-based flows and the
	// standalone function behave identically.
	// Keep accessibility compatible with BaseAdapter (protected).
	protected transformResult(
		raw: { data?: unknown; error?: any } | unknown,
		creds?: Record<string, unknown>
	): AuthResult | any {
		// Delegate to exported helper which returns shapes expected by tests.
		return transformResult(raw as any, creds ?? {})
	}

	private async handleSignIn(credentials: Record<string, unknown>): Promise<AuthResult | any> {
		const { email, password, provider, redirectTo } = credentials
		const mode = getAuthMode(credentials)

		try {
			const signInActions: Record<string, () => Promise<any>> = {
				password: async () => {
					const result = await signInWithEmailAndPassword(
						this.client,
						email as string,
						password as string
					)
					return result.user
				},
				oauth: async () => {
					const providerFactory = authProviders[provider as string]
					if (!providerFactory) {
						throw {
							code: 'auth/unsupported-provider',
							message: `Unsupported provider: ${provider}`
						}
					}
					const authProvider = providerFactory()
					const result = await signInWithPopup(this.client, authProvider)
					return result.user
				},
				magic: async () => {
					// eslint-disable-next-line @typescript-eslint/no-explicit-any
					const origin = (globalThis as any).window?.location?.origin ?? ''
					await sendSignInLinkToEmail(this.client, email as string, {
						url: redirectTo || origin,
						handleCodeInApp: true
					})
					// Return explicit shape used by transformResult
					return { data: null }
				},
				passkey: async () => {
					throw {
						code: 'auth/passkey-not-supported',
						message: 'Passkey authentication is not yet supported by this adapter'
					}
				}
			}

			const data = await signInActions[mode]()
			// If handler returned a user object, wrap into { data }
			const normalized = data && !('data' in data) ? { data } : data
			return this.transformResult(normalized, credentials)
		} catch (error) {
			return this.transformResult({ error }, credentials)
		}
	}

	private async handleSignUp(credentials: Record<string, unknown>): Promise<AuthResult | any> {
		const { email, password } = credentials
		try {
			const result = await createUserWithEmailAndPassword(
				this.client,
				email as string,
				password as string
			)
			return this.transformResult({ data: result.user }, credentials)
		} catch (error) {
			return this.transformResult({ error }, credentials)
		}
	}

	private async handleSignOut(): Promise<void> {
		await signOut(this.client)
	}

	public async signIn(credentials: Record<string, unknown>): Promise<AuthResult | any> {
		return this.handleSignIn(credentials)
	}

	public async signUp(credentials: Record<string, unknown>): Promise<AuthResult | any> {
		return this.handleSignUp(credentials)
	}

	public async signOut(): Promise<unknown> {
		await this.handleSignOut()
		return undefined
	}

	/**
	 * Return a session-like object matching the shape `handleSessionSync`
	 * expects: `{ type: 'success', data: { session: { user, expires_in } } }`.
	 *
	 * On the client, `this.client.currentUser` is populated after sign-in and
	 * is the authoritative source. On the server (Node, where Firebase Auth
	 * is unavailable), `currentUser` is always null — so we convert the session
	 * argument (a raw Firebase User or fabricated session) into the expected shape.
	 */
	public synchronize(session?: unknown): any {
		// Client-side: prefer the live currentUser (already authenticated)
		const liveUser = this.client?.currentUser ?? null
		if (liveUser) {
			return {
				type: 'success',
				data: {
					session: {
						user: {
							id: liveUser.uid,
							email: liveUser.email,
							role: 'user',
							user_metadata: {
								full_name: liveUser.displayName ?? undefined,
								avatar_url: liveUser.photoURL ?? undefined
							}
						},
						expires_in: 3600
					}
				}
			}
		}

		// Server-side: a client-supplied session object carries no proof
		// (raw uid/email or a fabricated {user, role} are both forgeable
		// with curl). Only the live SDK user above can establish a
		// session; anything supplied is rejected rather than trusted.
		// Server-side ID-token verification needs the Admin SDK — tracked
		// as follow-up work, not silently skipped here.
		if (session && typeof session === 'object') {
			return {
				type: 'error',
				error: { message: 'Invalid session' },
				message: 'Invalid session'
			}
		}

		return { type: 'success', data: { session: null } }
	}

	public onAuthChange(callback: AuthCallback): () => void {
		return this.handleSubscription(
			(cb) =>
				onAuthStateChanged(this.client, (user) => cb(user ? 'SIGNED_IN' : 'SIGNED_OUT', user)),
			callback
		)
	}

	public parseUrlError(url: string | { search?: string } | undefined): AuthResult | null {
		return parseUrlError(url)
	}
}

/**
 * Backwards-compatible factory function that returns a new instance of the class-based adapter.
 */
export function getAdapter(auth: any): FirebaseAuthAdapter {
	return new FirebaseAuthAdapter(auth)
}
