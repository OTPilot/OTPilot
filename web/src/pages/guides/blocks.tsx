import { useState } from 'react'
import type { GuideVideo } from './guides'

/** A guide's text, with its `code` and **bold** marks. */
export function Inline({ text }: { text: string }) {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/).map((part, i) => {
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

/** Nothing until the video is published. 16:9, its height reserved. */
export function GuideVideoPlayer({ video }: { video: GuideVideo }) {
  if (!video.published) return null
  return (
    <figure className="my-12">
      <video
        controls
        preload="none"
        playsInline
        poster={video.poster}
        width={1920}
        height={1080}
        aria-label={video.name}
        className="w-full h-auto aspect-video rounded-2xl border border-white/10 bg-black"
      >
        <source src={video.src} type="video/mp4" />
        {/* Not on by default: the subtitles are already burned into the picture. */}
        <track kind="captions" src={video.captions} srcLang="en" label="English" />
      </video>
      {video.note && <figcaption className="mt-3 text-sm text-zinc-500">{video.note}</figcaption>}
    </figure>
  )
}
