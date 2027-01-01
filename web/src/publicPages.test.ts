import robots from '../public/robots.txt?raw'
import { describe, expect, it } from 'vitest'
import { pageText, PUBLIC_PAGES, robotsAllows } from './publicPages'


describe('robots.txt', () => {
  it('lets crawlers reach every public page', () => {
    expect(PUBLIC_PAGES.filter(p => !robotsAllows(robots, p.path)).map(p => p.path)).toEqual([])
  })

  it('keeps the app out', () => {
    for (const path of ['/dashboard', '/dashboard/billing', '/auth/login', '/auth/callback']) expect(robotsAllows(robots, path), path).toBe(false)
  })

  it('reads rules as prefixes, longest wins (as Google does)', () => {
    expect(robotsAllows('User-agent: *\nDisallow: /auth', '/authy-alternative')).toBe(false)
    expect(robotsAllows('User-agent: *\nDisallow: /auth/', '/authy-alternative')).toBe(true)
    expect(robotsAllows('User-agent: *\nDisallow: /a\nAllow: /ab', '/abc')).toBe(true)
    expect(robotsAllows('User-agent: *\nDisallow: /*.json$', '/x.json')).toBe(false)
    expect(robotsAllows('User-agent: other\nDisallow: /', '/x')).toBe(true)
  })
})

describe('pageText', () => {
  it('ignores the footer\'s year, so 1 January changes no page', () => {
    const page = (year: number) => `<div id="root"><p>Since 2025</p><p>© <!-- -->${year}<!-- --> OTPilot</p></div></body>`
    expect(pageText(page(2027))).toBe(pageText(page(2026)))
    expect(pageText(page(2027))).toBe('Since 2025 © OTPilot')
  })

  it('is what the page shows, not its scripts or asset names', () => {
    const a = '<html><head><script src="/assets/a-123.js"></script></head><body><div id="root"><h1>Hi</h1><p>there</p><script>window.__data={"x":1}</script></div></body></html>'
    const b = a.replace('a-123', 'a-456').replace('"x":1', '"x":2')
    expect(pageText(a)).toBe('Hi there')
    expect(pageText(b)).toBe(pageText(a))
  })
})
