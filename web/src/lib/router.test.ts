import { describe, expect, it } from 'vitest'
import { withoutLoaders } from './router'

type R = { id: string; path?: string; index?: boolean; element?: string; loader?: unknown; children?: R[] }
const all = (list: R[]): R[] => list.flatMap(r => [r, ...all(r.children || [])])

describe('withoutLoaders', () => {
  it('drops the loader of every route, nested ones too, and keeps the rest', () => {
    const loader = async () => null
    const routes: R[] = [{ id: '0', path: '/', loader, element: 'root', children: [
      { id: '0-0', index: true, loader, element: 'landing' },
      { id: '0-1', path: 'dashboard', loader, children: [{ id: '0-1-0', index: true, loader, element: 'overview' }] },
    ] }]
    const out = withoutLoaders(routes)
    expect(all(out).map(r => r.loader)).toEqual([undefined, undefined, undefined, undefined])
    expect(all(out).map(r => r.id)).toEqual(['0', '0-0', '0-1', '0-1-0'])
    expect(out[0].element).toBe('root')
    expect(routes[0].loader).toBe(loader) // the routes given aren't changed
  })
})
