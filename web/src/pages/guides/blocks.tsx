import { useState, type ReactNode } from 'react'
import { embedUrl, youtubeId, type GuideVideo } from './guides'

/** A guide's text, with its `code`, **bold** and [link](href) marks. A link is
 * to this site or an https page elsewhere (a new tab); any other is text only. */
export function Inline({ text }: { text: string }): ReactNode {
  return text.split(/(\[[^\]]+\]\([^)\s]+\)|\*\*[^*]+\*\*|`[^`]+`)/).map((part, i) => {
    const link = part.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/)
    if (link) {
      const [, label, href] = link
      const external = href.startsWith('https://')
      // Not `//host`, nor `/\host`, which browsers read the same way.
      const internal = href.startsWith('#') || /^\/(?![/\\])/.test(href)
      if (!external && !internal) return <Inline key={i} text={label} />
      return <a key={i} href={href} {...(external && { target: '_blank', rel: 'noopener' })} className="text-teal-400 underline underline-offset-2 hover:text-teal-300"><Inline text={label} /></a>
    }
    if (part.startsWith('**')) return <b key={i} className="text-white font-medium">{part.slice(2, -2)}</b>
    if (part.startsWith('`')) return <code key={i} className="font-mono text-[0.9em] text-teal-300">{part.slice(1, -1)}</code>
    return part
  })
}

/** A guide's table. More than three columns don't fit a phone: they scroll
 * sideways, the first one staying in view. */
export function GuideTable({ table }: { table: { head: string[]; rows: string[][] } }) {
  const wide = table.head.length > 3
  const pinned = wide ? 'sticky left-0 z-10 bg-[#0a0a0f] w-32 min-w-32' : ''
  const column = wide ? 'min-w-36' : ''
  return (
    <div className="overflow-x-auto mb-4" {...(wide && { role: 'region', 'aria-label': 'Comparison table', tabIndex: 0 })}>
      <table className="w-full text-sm text-left border-collapse">
        <thead>
          <tr>{table.head.map((h, i) => <th key={h} scope="col" className={`py-2 pr-4 align-bottom text-zinc-300 font-semibold border-b border-white/10 ${i === 0 ? pinned : column}`}>{h}</th>)}</tr>
        </thead>
        <tbody>
          {table.rows.map((r) => (
            <tr key={r[0]}>{r.map((c, i) => (i === 0
              ? <th key={i} scope="row" className={`py-2 pr-4 align-top font-normal border-b border-white/5 text-zinc-300 ${pinned}`}><Inline text={c} /></th>
              : <td key={i} className={`py-2 pr-4 align-top border-b border-white/5 text-zinc-400 ${column}`}><Inline text={c} /></td>))}</tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** A terminal command with a Copy button. */
export function CodeBlock({ code }: { code: string }) {
  const [copied, setCopied] = useState(false)
  // Without clipboard access the command is still there to select.
  const copy = () => {
    navigator.clipboard?.writeText(code).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    }, () => {})
  }
  return (
    <div className="flex items-start gap-3 rounded-xl border border-white/10 bg-black/40 p-3 mb-4">
      <pre className="min-w-0 flex-1 py-1 text-[13px] font-mono text-teal-300 whitespace-pre-wrap break-words"><code>{code}</code></pre>
      <button type="button" onClick={copy} aria-live="polite" className="shrink-0 px-2.5 py-1 rounded-lg border border-white/10 text-xs text-zinc-300 hover:text-white hover:bg-white/5 transition-colors">{copied ? 'Copied' : 'Copy'}</button>
    </div>
  )
}

/** The YouTube player, loaded only once the visitor asks to play. */
export function YouTubeFrame({ id, title }: { id: string; title: string }) {
  return (
    <iframe
      src={`${embedUrl(id)}?autoplay=1`}
      title={title}
      allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
      allowFullScreen
      // The play button is gone: keep the keyboard on the player.
      ref={(frame) => frame?.focus()}
      className="w-full h-full border-0"
    />
  )
}

/** Nothing until the video is on YouTube. Our own poster, 16:9 with its height
 * reserved; nothing is asked of YouTube before the click. */
export function GuideVideoPlayer({ video }: { video: GuideVideo }) {
  const [playing, setPlaying] = useState(false)
  const id = youtubeId(video)
  if (!id) return null
  return (
    <figure className="my-12">
      <div className="aspect-video overflow-hidden rounded-2xl border border-white/10 bg-black">
        {playing ? <YouTubeFrame id={id} title={video.name} /> : (
          <button type="button" aria-label={`Play video: ${video.name}`} onClick={() => setPlaying(true)} className="group relative block w-full h-full cursor-pointer focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-teal-400">
            <img src={video.poster} alt="" width={1920} height={1080} className="w-full h-full object-cover" />
            <span className="absolute inset-0 flex items-center justify-center" aria-hidden="true">
              <span className="flex h-16 w-16 items-center justify-center rounded-full bg-zinc-950/80 text-white border border-white/20 group-hover:bg-teal-500 group-hover:text-zinc-950 transition-colors">
                <svg className="ml-1 h-7 w-7" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z" /></svg>
              </span>
            </span>
          </button>
        )}
      </div>
      <figcaption className="mt-3 text-sm text-zinc-500">
        {video.note && <>{video.note} </>}
        <a href={`https://www.youtube.com/watch?v=${id}`} target="_blank" rel="noopener noreferrer" className="text-teal-400 hover:text-teal-300">Watch on YouTube</a>
      </figcaption>
    </figure>
  )
}
