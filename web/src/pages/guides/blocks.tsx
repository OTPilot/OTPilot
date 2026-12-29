import { useState, type ReactNode } from 'react'
import { embedUrl, youtubeId, type GuideVideo } from './guides'

/** A guide's text, with its `code`, **bold** and [link](href) marks. */
export function Inline({ text }: { text: string }): ReactNode {
  return text.split(/(\[[^\]]+\]\([^)\s]+\)|\*\*[^*]+\*\*|`[^`]+`)/).map((part, i) => {
    const link = part.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/)
    if (link) return <a key={i} href={link[2]} className="text-teal-400 underline underline-offset-2 hover:text-teal-300"><Inline text={link[1]} /></a>
    if (part.startsWith('**')) return <b key={i} className="text-white font-medium">{part.slice(2, -2)}</b>
    if (part.startsWith('`')) return <code key={i} className="font-mono text-[0.9em] text-teal-300">{part.slice(1, -1)}</code>
    return part
  })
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
