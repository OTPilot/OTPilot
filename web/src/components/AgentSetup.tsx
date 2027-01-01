import { useRef, useState, type KeyboardEvent } from 'react'
import { AGENT_CLIENTS as CLIENTS } from '../lib/agentClients'

export default function AgentSetup() {
  const [tab, setTab] = useState('claude')
  const client = CLIENTS.find(c => c.id === tab)!
  const tabs = useRef<(HTMLButtonElement | null)[]>([])
  // Arrow keys (and Home / End) move between tabs, as a tablist should.
  const onKey = (e: KeyboardEvent, i: number) => {
    const n = CLIENTS.length
    const to = { ArrowRight: (i + 1) % n, ArrowLeft: (i - 1 + n) % n, Home: 0, End: n - 1 }[e.key]
    if (to === undefined) return
    e.preventDefault()
    setTab(CLIENTS[to].id)
    tabs.current[to]?.focus()
  }
  return (
    <div className="rounded-2xl border border-white/10 bg-white/[0.03] overflow-hidden text-left">
      <div className="flex flex-wrap gap-1 p-2 border-b border-white/10" role="tablist" aria-label="Your agent">
        {CLIENTS.map((c, i) => (
          <button
            key={c.id}
            ref={el => { tabs.current[i] = el }}
            id={`setup-tab-${c.id}`}
            role="tab"
            aria-selected={tab === c.id}
            aria-controls="setup-panel"
            tabIndex={tab === c.id ? 0 : -1}
            onKeyDown={e => onKey(e, i)}
            onClick={() => setTab(c.id)}
            className={`px-3 py-1.5 rounded-lg text-sm font-medium transition-colors ${tab === c.id ? 'bg-white/10 text-white' : 'text-zinc-400 hover:text-white'}`}
          >
            {c.label}
          </button>
        ))}
      </div>
      <div id="setup-panel" role="tabpanel" tabIndex={0} aria-labelledby={`setup-tab-${tab}`}>
      <ol className="p-5 space-y-4">
        {client.steps.map((s, i) => (
          <li key={i} className="flex gap-3">
            <span className="w-6 h-6 shrink-0 rounded-full bg-violet-400/15 text-violet-300 text-xs font-bold flex items-center justify-center">{i + 1}</span>
            <div className="min-w-0 flex-1">
              <p className="text-sm text-zinc-300 mb-2 break-words">{s.text}</p>
              {s.code && <pre className="text-[12.5px] font-mono text-zinc-200 bg-black/40 border border-white/10 rounded-lg p-3 overflow-x-auto whitespace-pre">{s.code}</pre>}
            </div>
          </li>
        ))}
        <li className="flex gap-3">
          <span className="w-6 h-6 shrink-0 rounded-full bg-violet-400/15 text-violet-300 text-xs font-bold flex items-center justify-center">{client.steps.length + 1}</span>
          <p className="text-sm text-zinc-300">In the extension, open <b className="text-white">Agents</b> and allow it the accounts it may use — or let it ask as it works.</p>
        </li>
      </ol>
      {client.note && <p className="mx-5 mb-5 text-sm text-amber-200 bg-amber-400/10 border border-amber-400/20 rounded-lg p-3 break-words">{client.note}</p>}
      </div>
      {!client.noPrompt && <div className="px-5 pb-5">
        <p className="text-sm text-zinc-400 mb-2">Or let your agent set itself up: paste this into it.</p>
        <pre className="text-[12.5px] font-mono text-zinc-200 bg-black/40 border border-white/10 rounded-lg p-3 overflow-x-auto whitespace-pre-wrap">Set up OTPilot by following https://otpilot.app/agent-setup/prompt.md</pre>
      </div>}
    </div>
  )
}
