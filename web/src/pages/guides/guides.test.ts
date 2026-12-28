import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import vercel from '../../../vercel.json?raw'
import llms from '../../../public/llms.txt?raw'
import { FREE_AGENTS, FREE_AGENT_USES, PERSONAL_PRICE } from '../../lib/agents'
import { PUBLIC_PAGES } from '../../publicPages'
import { CodeBlock, Inline, GuideVideoPlayer } from './blocks'
import { GUIDES, plain, videoObject } from './guides'

const PATH = '/guides/claude-sign-in-2fa'
const guide = () => GUIDES.find(g => g.path === PATH)!
const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el)
const videoFiles = Object.keys(import.meta.glob('/public/videos/*'))

describe('the Claude and 2FA guide', () => {
  it('is one public guide, with its limits and prices from lib/agents', () => {
    expect(guide().h1).toBe('How to let Claude Code sign in to sites with 2FA')
    expect(guide().faq.at(-1)!.a).toBe(`Free includes ${FREE_AGENTS} agent and ${FREE_AGENT_USES} uses a month (a sign-in, or a command run with a secret, is one). Personal is $${PERSONAL_PRICE.monthly} a month or $${PERSONAL_PRICE.yearly} a year, with no limit.`)
  })

  it('keeps /claude-code-2fa (the address in the video) only as a permanent redirect', () => {
    expect(JSON.parse(vercel).redirects).toContainEqual({ source: '/claude-code-2fa', destination: PATH, permanent: true })
    expect([...GUIDES, ...PUBLIC_PAGES].map(p => p.path)).not.toContain('/claude-code-2fa')
    expect(llms).not.toContain('/claude-code-2fa')
    expect(llms).toContain(PATH)
  })

  it('covers Claude Desktop, the plugin, the honest warning, activity and revoking', () => {
    const text = plain(JSON.stringify(guide().sections))
    for (const part of ['--profile', 'claude-desktop', '/plugin install otpilot --marketplace OTPilot/OTPilot', 'read the MCP server\'s stored key', 'activity', 'revoke', 'the site\'s address, username and password', 'Codes match · Continue', 'Codes match · Connect']) expect(text).toContain(part)
  })

  it('serves its video: captioned, its height reserved, subtitles off by default, never autoplaying', () => {
    const video = guide().video!
    for (const file of [video.src, video.poster, video.captions]) expect(videoFiles).toContain(`/public${file}`)
    const out = html(createElement(GuideVideoPlayer, { video }))
    for (const part of ['controls=""', 'preload="none"', 'playsInline=""', 'poster="/videos/claude-code-2fa.webp"', 'width="1920"', 'height="1080"', 'aspect-video', 'src="/videos/claude-code-2fa.mp4"', 'kind="captions"', 'src="/videos/claude-code-2fa.vtt"', 'The terminal is a recreation']) expect(out).toContain(part)
    expect(out).not.toMatch(/autoplay|default=""/i)
    expect(videoObject(video)).toMatchObject({ '@type': 'VideoObject', duration: 'PT39S', uploadDate: '2026-12-28T00:00:00Z', contentUrl: 'https://otpilot.app/videos/claude-code-2fa.mp4' })
  })

  it('shows nothing for a video not published yet', () => {
    const video = { ...guide().video!, published: null }
    expect(html(createElement(GuideVideoPlayer, { video }))).toBe('')
    expect(videoObject(video)).toBeNull()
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
