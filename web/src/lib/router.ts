import { createBrowserRouter } from 'react-router-dom'

// vite-react-ssg gives every route a client `loader` for its static-loader
// data. We have none, and a prerendered page's hydration data holds no
// loaderData, so React Router took itself for uninitialized: it rendered
// nothing while hydrating (no HydrateFallback), left the prerendered DOM in
// place, then rendered the page again beside it. Every prerendered page had
// two copies of everything, visible once they differ (signed in: one navbar
// with "Sign in", one without, shifted). Without those loaders the router is
// initialized from the hydration data and hydrates the prerendered page.
type RouteLike = { loader?: unknown; children?: RouteLike[] }

export function withoutLoaders<T extends RouteLike>(list: T[]): T[] {
  return list.map(r => ({ ...r, loader: undefined, ...(r.children ? { children: withoutLoaders(r.children) } : {}) }))
}

/** The browser router, without vite-react-ssg's static loaders (ViteReactSSG's customCreateRouter). */
export const createRouter: typeof createBrowserRouter = (routes, opts) => createBrowserRouter(withoutLoaders(routes), opts)
