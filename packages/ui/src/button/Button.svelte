<script>
	// import type { ButtonRootProps } from './types'

	let { ref = $bindable(null), href, type, children, disabled = false, ...restProps } = $props()

	// href is rendered verbatim by <a>: a `javascript:`/`data:` URL from data
	// is an XSS sink. Allow same-origin relatives and http(s)/mailto/tel only;
	// anything else renders inert (no href).
	function safeHref(value) {
		if (typeof value !== 'string' || !value) return undefined
		if (/[\u0000-\u0020\\]/.test(value)) return undefined
		// Protocol-relative resolves to whatever scheme the page uses (an
		// https→http downgrade included) — require an explicit scheme.
		if (value.startsWith('//')) return undefined
		try {
			const url = new URL(value, 'http://kavach.invalid')
			if (url.origin === 'http://kavach.invalid') return value
			return ['http:', 'https:', 'mailto:', 'tel:'].includes(url.protocol) ? value : undefined
		} catch {
			return undefined
		}
	}

	const resolvedHref = $derived(safeHref(href))
</script>

<svelte:element
	this={href ? 'a' : 'button'}
	data-button-root
	type={href ? undefined : type}
	href={resolvedHref && !disabled ? resolvedHref : undefined}
	disabled={href ? undefined : disabled}
	aria-disabled={href ? disabled : undefined}
	role={href && disabled ? 'link' : undefined}
	tabindex={href && disabled ? -1 : 0}
	bind:this={ref}
	{...restProps}
>
	{@render children?.()}
</svelte:element>
