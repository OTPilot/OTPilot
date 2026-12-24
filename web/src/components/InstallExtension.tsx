import { useBrowser, useMobile, browserMeta, CHROME_STORE_URL } from '../lib/browser'
import { installTarget } from '../lib/onboarding'
import { track } from '../lib/analytics'

/** The way to get the extension from this browser: the store's button, or what
 *  to do where there's none (Firefox, Safari, a phone). */
export default function InstallExtension({ location }: { location: 'onboarding' | 'invite' }) {
  const target = installTarget(useBrowser(), useMobile())
  const clicked = () => track('extension_install_click', { location })

  if (target.kind === 'mobile') {
    return (
      <p className="text-sm font-semibold text-zinc-200">
        {/* An invitation's link is for the phone's email: send them to the dashboard. */}
        {location === 'invite' ? 'Open otpilot.app/dashboard on your computer.' : 'Open this page on your computer.'}
      </p>
    )
  }
  if (target.kind === 'unsupported') {
    const link = (label: string, href: string) => (
      <a href={href} target="_blank" rel="noopener noreferrer" onClick={clicked}
        className="text-teal-300 underline hover:text-teal-200">{label}</a>
    )
    return (
      <p className="text-sm text-zinc-300">
        OTPilot works in {link('Chrome', CHROME_STORE_URL)} and {link('Edge', browserMeta.edge.href!)}.
      </p>
    )
  }
  return (
    <a href={target.href} target="_blank" rel="noopener noreferrer" onClick={clicked}
      className="inline-block px-4 py-2 rounded-lg bg-teal-400 text-zinc-950 text-sm font-semibold hover:bg-teal-300">
      Add to {target.name}
    </a>
  )
}
