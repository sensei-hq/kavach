import { clone, omit, pick } from 'ramda'
import { routeDepth, normalizePath } from './utils.js'

const appRouteKeys = [
	'home',
	'login',
	'logout',
	'session',
	'endpoints',
	'unauthorized',
	'data',
	'rpc',
	'jwks'
]

/** @type {import('./types').AppRoute} */
const defaultAppRoutes = {
	home: '/',
	login: '/auth',
	logout: '/logout',
	session: '/auth/session',
	unauthorized: null,
	endpoints: ['/api', '/data'],
	data: '/data',
	rpc: '/rpc',
	jwks: '/.well-known/jwks.json'
}

const defaultRouteRules = {
	login: { public: true },
	session: { public: true },
	home: { public: false },
	logout: { public: false },
	unauthorized: { public: false }
}

/**
 * Processes an array of route definitions by enriching with default values
 * and organizing them for efficient matching.
 *
 * @param {import('./types').RoutingRules}  rules - the routes, with errors excluded and enriched
 * @return {import('./types').RoutingRules} The enriched and structured route definitions.
 */
export function processRoutingRules(rules) {
	const enrichedRoutes = rules
		.filter((route) => !route.errors)
		.map((route) => ({
			...route,
			path: encodeURIComponent(route.path).replace(/%2F/g, '/')
		}))
		.sort((a, b) => b.depth - a.depth)

	return enrichedRoutes
}

/**
 * Organize routes by role, separating public routes for optimized access checks.
 *
 * @param {import('./types').RoutingRules} processedRoutes - Processed route definitions.
 * @return {import('./types').RoutingConfig} Organized routes, including a distinct entry for public routes.
 */
export function organizeRulesByRole(processedRoutes) {
	const routesByRole = { public: [], protected: {} }

	processedRoutes.forEach((route) => {
		if (route.public) {
			routesByRole.public.push(omit(['depth'], route))
		} else {
			const roles = Array.isArray(route.roles) ? route.roles : [route.roles]
			roles.forEach((role) => {
				if (!routesByRole.protected[role]) routesByRole.protected[role] = []
				routesByRole.protected[role].push(omit(['depth'], route))
			})
		}
	})
	return routesByRole
}

/**
 * Get authorized routes for a role. This will simplify the route matching process.
 *
 * @param {import('./types').RoutingConfig} config - Routes organized by public and protected roles.
 * @param {String}                          userRole     - User's role or null if unauthenticated.
 * @return {import('./types').RoutingRules} Authorized routes for the user's role.
 */
export function getAuthorizedRoutes(config, userRole) {
	let routes = [...config.public]

	if (userRole) {
		routes = [
			...routes,
			...(config.protected[userRole] || []),
			...(config.protected['*'] || [])
		].sort((a, b) => routeDepth(b.path) - routeDepth(a.path))
	}

	return routes
}

/**
 * Get restricted routes for a role. This will allow us to have .
 *
 * @param {import('./types').RoutingConfig} config - Routes organized by public and protected roles.
 * @param {String}                          userRole     - User's role or null if unauthenticated.
 */
export function getRestrictedRoutes(config, userRole) {
	const restricted = []

	Object.keys(config.protected)
		.filter((role) => (role !== '*' || !userRole) && role !== userRole)
		.forEach((role) => {
			config.protected[role].forEach((route) => {
				if (!Array.isArray(route.roles) || !route.roles.includes(userRole)) {
					if (!restricted.find((x) => x.path === route.path)) restricted.push(route)
				}
			})
		})

	return restricted.sort((a, b) => routeDepth(b.path) - routeDepth(a.path))
}
/**
 * Use provided routes or use defaults for pages
 *
 * @param {import('./types').SentryOptions} appRoutes
 * @returns {import('./types').AppRoute}
 */
export function processAppRoutes(appRoutes) {
	// Unknown keys (typos like `loginn`) were silently dropped by pick()
	// below — a misspelled login route quietly breaks protection.
	// Fail closed at startup instead.
	const unknownKeys = Object.keys(appRoutes ?? {}).filter((key) => !appRouteKeys.includes(key))
	if (unknownKeys.length) {
		throw new Error(
			`kavach sentry: unknown app route keys: ${unknownKeys.join(', ')} (valid: ${appRouteKeys.join(', ')})`
		)
	}

	const routes = pick(appRouteKeys, {
		...clone(defaultAppRoutes),
		...appRoutes
	})

	for (const key of ['home', 'login', 'logout', 'session', 'unauthorized', 'data', 'rpc', 'jwks']) {
		if (typeof routes[key] === 'string') routes[key] = normalizePath(routes[key])
	}
	if (Array.isArray(routes.endpoints)) {
		routes.endpoints = routes.endpoints.map((e) => (typeof e === 'string' ? normalizePath(e) : e))
	}

	if (!Array.isArray(routes.endpoints)) {
		routes.endpoints = [routes.endpoints]
	}

	if (!routes.endpoints.includes(routes.session)) {
		routes.endpoints.push(routes.session)
	}

	if (routes.jwks && !routes.endpoints.includes(routes.jwks)) {
		routes.endpoints.push(routes.jwks)
	}

	if (typeof routes.home !== 'function') {
		const staticHome = routes.home
		routes.home = Object.assign(() => staticHome, { _path: staticHome })
	}

	return routes
}

/**
 * Add rules for the default app routes
 *
 * @param {import('./types').RoutingRules} rules
 * @param {import('./types').AppRoute}     appRoutes
 * @returns {import('./types').RoutingRules}
 */
export function addRulesForAppRoutes(rules, appRoutes, options = {}) {
	options = { ...defaultRouteRules, ...options }

	Object.entries(options).forEach(([route, config]) => {
		const paths = Array.isArray(appRoutes[route]) ? appRoutes[route] : [appRoutes[route]]

		paths
			.map((p) => (typeof p === 'function' ? p._path : p))
			.filter((path) => typeof path === 'string' && path)
			.forEach((path) => {
				// Don't override user's explicit rules - skip if already defined
				const existingRule = rules.find((rule) => rule.path === path)
				if (existingRule) return

				const matchChild = rules.find(
					(rule) => path.startsWith(`${rule.path}/`) && rule.public === config.public
				)
				if (!matchChild) rules.push({ path, ...config })
			})
	})

	return rules
}
