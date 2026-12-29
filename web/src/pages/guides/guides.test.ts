import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import vercel from '../../../vercel.json?raw'
import llms from '../../../public/llms.txt?raw'
import automation from '../AgentAutomation.tsx?raw'
import { FREE_AGENTS, FREE_AGENT_USES, PERSONAL_PRICE } from '../../lib/agents'
import { PUBLIC_PAGES } from '../../publicPages'
import { CodeBlock, Inline, GuideVideoPlayer, YouTubeFrame } from './blocks'
import GuidePage from './GuidePage'
import { GUIDES, plain, videoObject } from './guides'

// The page's <head> needs the site's provider: the tests read the body.
vi.mock('vite-react-ssg', () => ({ Head: () => null }))

const PATH = '/guides/claude-sign-in-2fa'
const guide = () => GUIDES.find(g => g.path === PATH)!
const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el)
const screens = Object.keys(import.meta.glob('/public/screens/*'))
const ID = 'demo-vid_01'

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

  it('has its video on YouTube', () => {
    expect(videoObject(guide().video!)?.embedUrl).toBe('https://www.youtube-nocookie.com/embed/9keXwOV33oc')
  })

  it('a video not on YouTube yet: no player, poster, note or VideoObject', () => {
    const video = { ...guide().video!, youtubeId: null }
    expect(html(createElement(GuideVideoPlayer, { video }))).toBe('')
    expect(videoObject(video)).toBeNull()
  })

  it('with an id: its own poster behind a named button, a YouTube link, and nothing from YouTube yet', () => {
    const video = { ...guide().video!, youtubeId: ID }
    expect(screens).toContain(`/public${video.poster}`)
    const out = html(createElement(GuideVideoPlayer, { video }))
    for (const part of ['<button type="button" aria-label="Play video: ', 'src="/screens/claude-code-2fa.webp"', 'width="1920"', 'height="1080"', 'aspect-video', 'The terminal is a recreation', `href="https://www.youtube.com/watch?v=${ID}"`, '>Watch on YouTube</a>']) expect(out).toContain(part)
    expect(out).not.toMatch(/<iframe|youtube-nocookie|ytimg/)
  })

  it('on play: the no-cookie embed, titled, able to go full screen', () => {
    const out = html(createElement(YouTubeFrame, { id: ID, title: 'A title' }))
    for (const part of [`src="https://www.youtube-nocookie.com/embed/${ID}?autoplay=1"`, 'title="A title"', 'allow="autoplay; ', 'allowFullScreen=""']) expect(out).toContain(part)
  })

  it('describes it with embedUrl and our own thumbnail', () => {
    const data = videoObject({ ...guide().video!, youtubeId: ID })!
    expect(data).toMatchObject({ '@type': 'VideoObject', duration: 'PT39S', uploadDate: '2026-12-28T00:00:00Z', embedUrl: `https://www.youtube-nocookie.com/embed/${ID}`, thumbnailUrl: 'https://otpilot.app/screens/claude-code-2fa.webp' })
    expect(data).not.toHaveProperty('contentUrl')
  })

  it('takes only an id of YouTube\'s form (not a URL or anything else)', () => {
    for (const youtubeId of ['', 'short', 'https://youtu.be/abc', 'abc"onload=1', `${ID}x`]) {
      const video = { ...guide().video!, youtubeId }
      expect(html(createElement(GuideVideoPlayer, { video })), youtubeId).toBe('')
      expect(videoObject(video), youtubeId).toBeNull()
    }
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

describe('the "why AI agents fail to log in" guide', () => {
  const FAIL = '/guides/why-ai-agents-fail-to-log-in'
  const fail = () => GUIDES.find(g => g.path === FAIL)!

  it('is a public guide, listed in llms.txt', () => {
    expect(fail().h1).toBe('Why AI agents fail to log in, and how to fix it')
    expect(PUBLIC_PAGES.map(p => p.path)).toContain(FAIL)
    expect(llms).toContain(FAIL)
  })

  it('links every reason in its first table to that reason\'s section', () => {
    const [index, ...rest] = fail().sections
    const ids = rest.flatMap(s => (s.id ? [s.id] : []))
    expect(ids).toEqual(['bot-check', 'wrong-2fa', 'never-signed-in', 'session-not-carried', 'sign-in-with-google', 'retrying', 'the-account'])
    const cells = index.table!.rows.map(r => r[1]).join(' ')
    expect([...cells.matchAll(/\]\(#([^)]+)\)/g)].map(m => m[1])).toEqual(ids)
    const out = html(createElement(GuidePage, { guide: fail() }))
    for (const id of ids) {
      expect(out, id).toContain(`id="${id}"`)
      expect(out, id).toContain(`href="#${id}"`)
    }
  })

  it('reads links in text, and leaves them out of structured data', () => {
    expect(html(createElement(Inline, { text: 'see [the **guide**](/guides/x) now' }))).toMatch(/^see <a href="\/guides\/x"[^>]*>the <b[^>]*>guide<\/b><\/a> now$/)
    expect(plain('see [the **guide**](/guides/x) now')).toBe('see the guide now')
  })

  it('is linked from the Claude guide and the Playwright one', () => {
    for (const path of [PATH, '/guides/playwright-2fa-login']) expect(JSON.stringify(GUIDES.find(g => g.path === path)!.sections), path).toContain(`](${FAIL})`)
    expect(automation).toContain(`href="${FAIL}"`)
  })
})

describe('links inside the guides', () => {
  it('every internal one goes to a public page', () => {
    const pages = PUBLIC_PAGES.map(p => p.path)
    const links = [...JSON.stringify(GUIDES).matchAll(/\]\((\/[^)#]*)(?:#[^)]*)?\)/g)].map(m => m[1])
    expect(links.length).toBeGreaterThan(0)
    for (const link of links) expect(pages).toContain(link)
  })
})

describe('external links in guide text', () => {
  const link = (href: string) => html(createElement(Inline, { text: `see [the docs](${href}) now` }))

  it('opens an https one in a new tab, without the opener', () => {
    expect(link('https://docs.example.com/a?b=1')).toMatch(/^see <a href="https:\/\/docs\.example\.com\/a\?b=1" target="_blank" rel="noopener"[^>]*>the docs<\/a> now$/)
  })

  it('keeps internal ones in the same tab', () => {
    for (const href of ['/guides/x', '#honest-limit']) expect(link(href)).not.toMatch(/target=|rel=/)
  })

  it('shows only the text of any other scheme', () => {
    for (const href of ['http://docs.example.com', 'javascript:alert`1`', 'data:text/html,x', 'mailto:a@acme.example', '//evil.example', '/\\evil.example', 'docs.example.com']) {
      expect(link(href), href).toBe('see the docs now')
    }
  })

  it('every link in a guide is internal or https', () => {
    for (const [, href] of JSON.stringify(GUIDES).matchAll(/\]\(([^)]+)\)/g)) expect(href).toMatch(/^(https:\/\/|\/|#)/)
  })
})

describe('the AI agent password manager comparison', () => {
  const COMPARE = '/ai-agent-password-manager'
  const page = () => GUIDES.find(g => g.path === COMPARE)!
  const table = () => page().sections.find(s => s.table)!.table!
  const out = () => html(createElement(GuidePage, { guide: page() }))

  it('compares the four products, each with a cell per question', () => {
    expect(table().head).toEqual(['', 'OTPilot', '1Password', 'Proton Pass', 'Bitwarden MCP server'])
    for (const row of table().rows) expect(row, row[0]).toHaveLength(5)
    expect(table().rows.at(-1)![1]).toBe(`Yes: ${FREE_AGENTS} agent, ${FREE_AGENT_USES} uses a month`)
    expect(page().faq.at(-1)!.a).toContain(`$${PERSONAL_PRICE.monthly}/month`)
  })

  it('has its own date and leaves the other comparisons\' date alone', () => {
    expect(page().title).toContain('(December 2026)')
    expect(JSON.stringify(page())).not.toContain('October 2026')
    for (const path of ['/1password-alternative']) expect(JSON.stringify(GUIDES.find(g => g.path === path))).toContain('October 2026')
  })

  it('links its sources in a new tab', () => {
    for (const href of ['https://www.1password.dev/security-for-ai', 'https://proton.me/support/pass-access-tokens', 'https://github.com/bitwarden/mcp-server', 'https://github.com/bitwarden/agent-access']) {
      expect(out()).toContain(`href="${href}" target="_blank" rel="noopener"`)
    }
  })

  it('shows the Claude guide\'s video, after "Which one fits you"', () => {
    expect(page().video).toBe(guide().video)
    expect(videoObject(page().video!)).not.toBeNull()
    const text = out()
    const at = text.indexOf('aria-label="Play video: ')
    expect(at).toBeGreaterThan(text.indexOf('Which one fits you'))
    expect(at).toBeLessThan(text.indexOf('Side by side'))
    expect(text.split('aria-label="Play video: ')).toHaveLength(2)
  })

  it('keeps a wide table inside the page: it scrolls, its first column fixed', () => {
    const text = out()
    expect(text).toMatch(/<div[^>]*role="region"[^>]*tabindex="0"[^>]*overflow-x-auto|<div[^>]*overflow-x-auto[^>]*role="region"[^>]*tabindex="0"/)
    expect(text.match(/<th scope="row" class="[^"]*sticky left-0/g)).toHaveLength(table().rows.length)
  })

  it('ends its questions with the Claude Code setup link', () => {
    const text = out()
    expect(text.indexOf('>Set it up with Claude Code</a>')).toBeGreaterThan(text.indexOf('How much does it cost?'))
  })
})
