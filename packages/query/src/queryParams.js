import { parseFilter } from './parser.js'
import { parseOrder } from './order.js'
import { isValidColumnName } from './validation.js'

/** Hard ceiling for `limit`: an unbounded client value must not become an unbounded fetch. */
const MAX_LIMIT = 1000

/**
 * Validate the select list: `*` or a comma list of plain column names.
 * Rejects PostgREST embedding/alias syntax (`*,secrets(password)`, `x:secrets`)
 * — this parser's contract is plain columns on one table.
 *
 * @param {string} columns
 * @returns {string}
 */
function parseColumns(columns) {
	const items = String(columns)
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean)
	if (items.length === 0 || items.some((c) => c !== '*' && !isValidColumnName(c))) {
		throw new Error(`Invalid columns value: "${columns}"`)
	}
	return items.join(',')
}

/**
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clampPageParam(value, min, max) {
	const n = Number(value)
	if (!Number.isFinite(n)) throw new Error(`Invalid page parameter: "${value}"`)
	return Math.min(max, Math.max(min, Math.floor(n)))
}

/**
 * @typedef {Object} QueryParams
 * @property {string} columns
 * @property {import('./parser.js').FilterDescriptor[]} filters
 * @property {import('./order.js').OrderDescriptor[]} orders
 * @property {number} [limit]
 * @property {number} [offset]
 * @property {string} [count]
 */

/**
 * Parse a flat query options object into structured params.
 *
 * @param {Object} [data]
 * @returns {QueryParams}
 */
export function parseQueryParams(data) {
	const { columns = '*', filter, order, limit, offset, count } = data ?? {}

	return {
		columns: parseColumns(columns),
		filters: parseFilter(filter),
		orders: parseOrder(order),
		limit: limit !== undefined ? clampPageParam(limit, 1, MAX_LIMIT) : undefined,
		offset: offset !== undefined ? clampPageParam(offset, 0, Number.MAX_SAFE_INTEGER) : undefined,
		count: count || undefined
	}
}
