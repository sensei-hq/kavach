import {
	signIn,
	signUp,
	signOut,
	fetchAuthSession,
	signInWithRedirect,
	getCurrentUser
} from 'aws-amplify/auth'
import { Hub } from 'aws-amplify/utils'
import { BaseAdapter } from 'kavach'
import type { AuthAdapter, AuthCallback, AuthResult } from 'kavach'

function omit(keys: string[], obj: Record<string, unknown>): Record<string, unknown> {
	const result = { ...obj }
	for (const key of keys) {
		delete result[key]
	}
	return result
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function transformResult(result: any, credentials: Record<string, unknown>): AuthResult {
	const creds = omit(['password'], credentials)

	if (result?.error) {
		// Never surface the provider's message or code: NotAuthorized vs
		// UserNotFound vs UsernameExists each enumerate account state.
		const code = result.error.code || result.error.name || undefined
		const CREDENTIAL_CODES = new Set([
			'NotAuthorizedException',
			'UserNotFoundException',
			'UserNotConfirmedException'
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

	if (creds.provider === 'magic') {
		const message = `Magic link has been sent to "${creds.email}".`
		// Magic-link responses are informational and include credentials
		return { type: 'info', message, data: result?.data ?? null, credentials: creds }
	}

	// Standard success response includes credentials
	return { type: 'success', data: result?.data ?? null, credentials: creds }
}

export function getAuthMode(credentials: Record<string, unknown>): 'magic' | 'password' | 'oauth' {
	const { password, provider } = credentials
	if (provider === 'magic') return 'magic'
	if (password) return 'password'
	return 'oauth'
}

export function parseUrlError(url: string | { search?: string } | undefined): AuthResult | null {
	try {
		const search = typeof url === 'string' ? url : (url?.search ?? '')
		const params = new URLSearchParams(search)
		const errorCode = params.get('error')

		if (errorCode) {
			return {
				type: 'error' as const,
				code: errorCode,
				message: 'Authentication failed. Please try signing in again.'
			}
		}
	} catch {
		// invalid URL, return null
	}
	return null
}

/**
 * Class-based Amplify adapter
 *
 * Encapsulates the amplify client interactions in a named class that implements
 * the shared AuthAdapter interface. This replaces the previous factory-style
 * `getAdapter()` that returned a plain object, enabling easier extension and
 * clearer instance state management.
 */
export class AmplifyAuthAdapter extends BaseAdapter implements AuthAdapter {
	/**
	 * No explicit client instance is required for aws-amplify's auth helpers used
	 * here, but keeping this constructor allows extension in future.
	 */
	constructor(options?: any) {
		super(undefined, options)
	}

	private async handleSignIn(credentials: Record<string, unknown>): Promise<AuthResult> {
		const { email, password, provider } = credentials
		const mode = getAuthMode(credentials)

		try {
			const signInActions = {
				password: async () => {
					const result = await signIn({ username: email as string, password: password as string })
					return result
				},
				oauth: async () => {
					// eslint-disable-next-line @typescript-eslint/no-explicit-any
					await signInWithRedirect({ provider: provider as any })
					return null
				},
				magic: async () => {
					await signIn({ username: email as string, options: { authFlowType: 'USER_AUTH' } })
					return null
				}
			}

			const data = await signInActions[mode]()
			return transformResult({ data }, credentials)
		} catch (error) {
			return transformResult({ error }, credentials)
		}
	}

	private async handleSignUp(credentials: Record<string, unknown>): Promise<AuthResult> {
		const { email, password } = credentials
		try {
			const result = await signUp({ username: email as string, password: password as string })
			return transformResult({ data: result }, credentials)
		} catch (error) {
			return transformResult({ error }, credentials)
		}
	}

	private async handleSignOut(): Promise<void> {
		await signOut()
	}

	public async signIn(credentials: Record<string, unknown>): Promise<AuthResult> {
		return this.handleSignIn(credentials)
	}

	public async signUp(credentials: Record<string, unknown>): Promise<AuthResult> {
		return this.handleSignUp(credentials)
	}

	public async signOut(): Promise<unknown> {
		await this.handleSignOut()
		return undefined
	}

	public async synchronize(): Promise<AuthResult> {
		try {
			const session = await fetchAuthSession()
			const user = await getCurrentUser()
			return { type: 'success', data: { session, user } }
		} catch {
			return {
				type: 'error',
				error: { message: 'Invalid session' },
				message: 'Invalid session'
			}
		}
	}

	public onAuthChange(callback: AuthCallback): () => void {
		// Use BaseAdapter subscription helper to normalize Hub.listen into AuthCallback contract.
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		return this.handleSubscription(
			(cb) =>
				Hub.listen('auth', ({ payload }: any) => {
					const event = payload.event === 'signedIn' ? 'SIGNED_IN' : 'SIGNED_OUT'
					void cb(event, payload.data)
				}),
			callback
		)
	}

	public parseUrlError(url: string | { search?: string } | undefined) {
		return parseUrlError(url)
	}

	// optional capabilities property left undefined by default
	declare public capabilities?: string[]
}

/**
 * Backwards-compatible factory function.
 * Returns an instance of the class-based adapter so existing call-sites that
 * use `getAdapter()` don't need to change.
 */
export function getAdapter(): AmplifyAuthAdapter {
	return new AmplifyAuthAdapter()
}
