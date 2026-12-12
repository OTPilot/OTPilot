import { Outlet } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import ConsentBanner from './components/ConsentBanner'
import AnalyticsRouter from './components/AnalyticsRouter'

const queryClient = new QueryClient()

export default function Root() {
  return (
    <QueryClientProvider client={queryClient}>
      <AnalyticsRouter />
      <Outlet />
      <ConsentBanner />
    </QueryClientProvider>
  )
}
