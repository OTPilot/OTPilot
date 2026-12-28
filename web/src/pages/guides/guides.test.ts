import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { FREE_AGENTS, FREE_AGENT_USES, PERSONAL_PRICE } from '../../lib/agents'
import { PUBLIC_PAGES } from '../../publicPages'
import { CodeBlock, Inline, GuideVideoPlayer } from './blocks'
import { GUIDES, plain, videoObject } from './guides'

const guide = () => GUIDES.find(g => g.path === '/claude-code-2fa')!
const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el)

describe('/claude-code-2fa', () => {
  it('is a public guide, with its limits and prices from lib/agents', () => {
    expect(guide().kind).toBe('guide')
    expect(PUBLIC_PAGES.some(p => p.path === '/claude-code-2fa')).toBe(true)
    expect(guide().faq.at(-1)!.a).toBe(`Free includes ${FREE_AGENTS} agent and ${FREE_AGENT_USES} uses a month (each sign-in is one). Personal is $${PERSONAL_PRICE.monthly} a month or $${PERSONAL_PRICE.yearly} a year, with no limit.`)
  })

  it('has no video until its file is published', () => {
    const video = guide().video!
    expect(video.published).toBeNull()
    expect(html(createElement(GuideVideoPlayer, { video }))).toBe('')
    expect(videoObject(video)).toBeNull()
  })

  it('once published: a captioned player with its height reserved, and VideoObject', () => {
    const video = { ...guide().video!, published: '2026-01-02' }
    const out = html(createElement(GuideVideoPlayer, { video }))
    for (const part of ['controls=""', 'preload="none"', 'playsInline=""', 'poster="/videos/claude-code-2fa.webp"', 'width="1920"', 'height="1080"', 'aspect-video', 'src="/videos/claude-code-2fa.mp4"', 'kind="captions"', 'src="/videos/claude-code-2fa.vtt"']) expect(out).toContain(part)
    expect(out.toLowerCase()).not.toContain('autoplay')
    expect(videoObject(video)).toMatchObject({ '@type': 'VideoObject', uploadDate: '2026-01-02', contentUrl: 'https://otpilot.app/videos/claude-code-2fa.mp4' })
  })

  it('shows commands with a Copy button', () => {
    const out = html(createElement(CodeBlock, { code: 'npx -y @otpilot/mcp@latest' }))
    expect(out).toContain('<pre')
    expect(out).toContain('>Copy</button>')
  })

  it('reads **bold** and `code`, and leaves them out of structured data', () => {
    expect(html(createElement(Inline, { text: 'a **b** and `c`' }))).toMatch(/^a <b[^>]*>b<\/b> and <code[^>]*>c<\/code>$/)
    expect(plain('a **b** and `c`')).toBe('a b and c')
  })
})
