/**
 * Get the depth of the route
 *
 * @param {string} route
 * @returns {number}
 */
export function routeDepth(route) {
	return typeof route === 'string' ? route.split('/').length - 1 : 0
}

/**
 * Fill in missing properties for a route
 *
 * @param {import('./types').Route} route
 * @returns {import('./types').Route}
 */
export function fillMissingProps(route) {
	return {
		public: false,
		roles: '*',
		...route,
		depth: routeDepth(route.path)
	}
}

/**
 * Normalize a path for matching: decode percent-encoded characters
 * once (so /%61dmin cannot slip past a /admin rule while the router
 * serves the decoded path), treat backslashes as slashes, collapse
 * duplicate slashes, and resolve dot segments. Applied to BOTH the
 * request path and rule paths so encodings cannot desync them.
 *
 * @param {string} path
 * @returns {string}
 */
export function normalizePath(path) {
	if (typeof path !== 'string') return path
	let normalized = path.replaceAll('\\', '/')
	try {
		normalized = decodeURI(normalized)
	} catch {
		// malformed percent-encoding: keep the raw form (fails matching)
	}
	normalized = normalized.replace(/\/{2,}/g, '/')
	const parts = []
	for (const segment of normalized.split('/')) {
		if (segment === '.') continue
		if (segment === '..') {
			parts.pop()
			continue
		}
		parts.push(segment)
	}
	normalized = parts.join('/')
	if (!normalized.startsWith('/')) normalized = `/${normalized}`
	return normalized
}

/**
 * Find the route that matches the path
 *
 * @param {Array<string>} routes
 * @param {string}        path
 * @returns {string}
 */
export function findMatchingRoute(routes, path) {
	const normalized = normalizePath(path)
	return routes.find((route) => {
		const routePath = normalizePath(typeof route === 'string' ? route : route.path)
		return normalized === routePath || normalized.startsWith(`${routePath}/`)
	})
}

/**
 * Check if a route is an endpoint route
 *
 * @param {Array<string>} endpoints
 * @param {string}        route
 * @returns {boolean}
 */
export function isEndpointRoute(endpoints, route) {
	const match = findMatchingRoute(endpoints, route)
	return Boolean(match)
}

/**
 * Get redirect paths for various app routes
 *
 * @param {import('./types').AppRoute} app
 * @returns {import('./types').Redirects}
 */
export function getRedirects(app) {
	return {
		401: app.login,
		403: app.unauthorized ?? app.home,
		302: app.home
	}
}
