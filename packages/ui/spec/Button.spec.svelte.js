import { describe, expect, it, beforeEach } from 'vitest'
import { cleanup, render } from '@testing-library/svelte'
import Button from '../src/button/Button.svelte'

describe('Button.svelte href allowlist', () => {
	beforeEach(() => {
		cleanup()
	})

	it('renders safe hrefs verbatim', () => {
		for (const href of ['/dashboard', '#top', 'https://example.com/x', 'mailto:a@b.com']) {
			const { container } = render(Button, { props: { href } })
			expect(container.querySelector('a')?.getAttribute('href')).toBe(href)
			cleanup()
		}
	})

	it('drops javascript:/data:/protocol-relative hrefs', () => {
		for (const href of ['javascript:alert(1)', 'data:text/html;base64,x', '//evil.example.com']) {
			const { container } = render(Button, { props: { href } })
			expect(container.querySelector('a')?.getAttribute('href')).toBeNull()
			cleanup()
		}
	})

	it('renders a button element when no href is given', () => {
		const { container } = render(Button, { props: {} })
		expect(container.querySelector('button')).not.toBeNull()
	})
})
