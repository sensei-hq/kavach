import { describe, expect, it } from 'vitest'
import {
	findMatchingRoute,
	fillMissingProps,
	isEndpointRoute,
	routeDepth,
	normalizePath
} from '../src/utils'

describe('utils', () => {
	describe('routeDepth', () => {
		it('should return the depth of the route', () => {
			expect(routeDepth('')).toBe(0)
			expect(routeDepth(1)).toBe(0)
			expect(routeDepth('/')).toBe(1)
			expect(routeDepth('/home')).toBe(1)
			expect(routeDepth('/home/about')).toBe(2)
			expect(routeDepth('/home/about/contact')).toBe(3)
		})
	})
	describe('fillMissingProps', () => {
		it('should fill missing props', () => {
			expect(fillMissingProps({ path: '/api' })).toEqual({
				path: '/api',
				public: false,
				roles: '*',
				depth: 1
			})
		})
		it('should retain public property if provided', () => {
			expect(fillMissingProps({ path: '/api', public: true })).toEqual({
				path: '/api',
				public: true,
				roles: '*',
				depth: 1
			})
		})
		it('should retain roles property if provided', () => {
			expect(fillMissingProps({ path: '/api', public: true, roles: 'admin' })).toEqual({
				path: '/api',
				public: true,
				roles: 'admin',
				depth: 1
			})
		})
		it('should override depth property if provided', () => {
			expect(
				fillMissingProps({
					path: '/api',
					public: true,
					roles: 'admin',
					depth: 2
				})
			).toEqual({ path: '/api', public: true, roles: 'admin', depth: 1 })
		})
	})
	describe('findMatchingRoute', () => {
		it('should find a matching route', () => {
			const routes = ['/home/about/contact', '/home/about', '/home']
			expect(findMatchingRoute(routes, '/home')).toEqual('/home')
			expect(findMatchingRoute(routes, '/home/about')).toEqual('/home/about')
			expect(findMatchingRoute(routes, '/me')).toBeUndefined()
		})
	})

	describe('isEndpointRoute', () => {
		const endpoints = ['/api', '/data']
		it('should return true if the route is an endpoint route', () => {
			expect(isEndpointRoute(endpoints, '/api/sync')).toBe(true)
			expect(isEndpointRoute(endpoints, '/api/sync/abc')).toBe(true)
		})
		it('should return false if the route is not an endpoint route', () => {
			expect(isEndpointRoute(endpoints, '/home/about')).toBe(false)
		})
	})
})

describe('path normalization (security)', () => {
	it('normalizePath decodes percent-encoded unreserved characters once', () => {
		expect(normalizePath('/docs/%61dmin')).toBe('/docs/admin')
		expect(normalizePath('/docs/%252fadmin')).toBe('/docs/%2fadmin')
	})

	it('normalizePath resolves dot segments, backslashes and duplicate slashes', () => {
		expect(normalizePath('/docs/../admin')).toBe('/admin')
		expect(normalizePath('/docs/./admin')).toBe('/docs/admin')
		expect(normalizePath('/docs\\admin')).toBe('/docs/admin')
		expect(normalizePath('//docs//admin')).toBe('/docs/admin')
		expect(normalizePath('/')).toBe('/')
	})

	it('findMatchingRoute cannot be bypassed with encoded letters', () => {
		expect(findMatchingRoute(['/docs/admin'], '/docs/%61dmin')).toBe('/docs/admin')
		expect(findMatchingRoute(['/admin'], '/docs/../admin')).toBe('/admin')
	})
})
