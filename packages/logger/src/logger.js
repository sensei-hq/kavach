import { defaultLogLevel, zeroLogger, loggingLevels, pass, runningOn } from './constants.js'

/**
 * Converts a value into an object using provided key
 *
 * @param {*} value
 * @param {string} key
 * @returns {object}
 */
export function asObject(value, key = 'message') {
	return value ? (typeof value === 'object' ? value : { [key]: value }) : {}
}

const REDACTED = '[redacted]'
const MAX_DEPTH = 8
/** Keys whose values never reach a log sink (substring match, fail-safe). */
const SENSITIVE_KEY =
	/pass(word)?|pwd|secret|token|authorization|cookie|credential|api[_-]?key|private[_-]?key|client[_-]?secret/i
/** JWT-shaped strings (eyJ…) anywhere in a value, even under innocent keys. */
const JWT_LIKE = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g

/**
 * Deep-copy a log payload with secrets removed: values under sensitive
 * keys become '[redacted]', JWT-shaped substrings in strings are blanked,
 * cycles and over-deep structures are cut. Auth flows log sessions and
 * credentials-adjacent data; this is the last line before the sink.
 *
 * @param {*} value
 * @param {number} [depth]
 * @param {WeakSet<object>} [seen]
 * @returns {*}
 */
export function redact(value, depth = 0, seen = new WeakSet()) {
	if (value === null || value === undefined) return value
	if (typeof value === 'string') return value.replace(JWT_LIKE, REDACTED)
	if (typeof value !== 'object') return value
	if (seen.has(value) || depth > MAX_DEPTH) return REDACTED
	seen.add(value)
	if (value instanceof Error) {
		const out = { name: value.name, message: redact(value.message, depth + 1, seen) }
		for (const [k, v] of Object.entries(value)) {
			out[k] = SENSITIVE_KEY.test(k) ? REDACTED : redact(v, depth + 1, seen)
		}
		return out
	}
	if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1, seen))
	const out = {}
	for (const [k, v] of Object.entries(value)) {
		out[k] = SENSITIVE_KEY.test(k) ? REDACTED : redact(v, depth + 1, seen)
	}
	return out
}

/**
 * Generic logger function
 *
 * - adds log level, runtime environment and logging timestamp to the log data
 * - offloads writng to a LogWriter instance
 *
 * @param {import('./types').LogWriter}     writer
 * @param {String}                          level
 * @param {Object}                          content
 * @param {import('./types').LoggerContext} context
 * @returns {Promise<void>}
 */
export async function log(writer, level, content, context = {}) {
	const currentDate = new Date()
	const { message, data = null, error = null } = asObject(content)

	await writer.write({
		level,
		running_on: runningOn,
		logged_at: currentDate.toISOString(),
		context,
		message,
		data: redact(data),
		error: redact(error)
	})
}

/**
 * Get a logger for a context. Context includes attributes like package, module, method
 *
 * @param {import('./types').LogWriter}     writer
 * @param {import('./types').LoggerContext} context
 * @returns {import('./types').Logger}
 */
export function getContextLogger(writer, level, context) {
	const levelValue = loggingLevels[level]
	const logger = Object.entries(loggingLevels)
		.map(([levelName, value]) => ({
			[levelName]:
				value <= levelValue
					? (message, data = null, error = null) =>
							log(writer, levelName, { message, data, error }, context)
					: pass
		}))
		.reduce((acc, orig) => ({ ...acc, ...orig }), {})

	logger.getContextLogger = (newContext) =>
		getContextLogger(writer, level, { ...context, ...newContext })

	return logger
}

/**
 * Creates a log level from a string
 *
 * @param {string} level
 * @returns {import('./types').LogLevel}
 */
export function getLogLevel(level) {
	return level in loggingLevels ? level : defaultLogLevel
}

/**
 * Get a logger object using a writer and log level
 *
 * - Log level defaults to 'error'
 * - Logger instance defaults to a zero logger when an invalid writer is provided
 *
 * @param {*} writer  Any writer object with a write method
 * @param {import('./types').LoggerOptions} options
 * @returns {import('./types').Logger}
 */
export function getLogger(writer, options = {}) {
	const level = getLogLevel(options.level)
	const context = options.context ?? {}

	if (!writer || typeof writer.write !== 'function') return zeroLogger

	return getContextLogger(writer, level, context)
}
