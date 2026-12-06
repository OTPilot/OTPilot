import { useCrisp } from '../lib/useCrisp'
import { Seo } from '../seo'
import Navbar from '../components/Navbar'
import Hero from '../components/Hero'
import TeamTwoFactor from '../components/TeamTwoFactor'
import Showcase from '../components/Showcase'
import SecuritySection from '../components/SecuritySection'
import Features from '../components/Features'
import AgentsSection from '../components/AgentsSection'
import HowItWorks from '../components/HowItWorks'
import Pricing from '../components/Pricing'
import FAQ from '../components/FAQ'
import Footer from '../components/Footer'

export default function Landing() {
  useCrisp()
  return (
    <div className="min-h-screen bg-[#0a0a0f]">
      <Seo
        title="OTPilot — Password manager with built-in 2FA"
        description="Password manager with built-in 2FA for Chrome, and the authenticator your AI agents can use: fills your password and 2FA code on sign-in pages, and signs your agents in to 2FA accounts without handing them the password. End-to-end encrypted, free to start."
        path="/"
      />
      <Navbar />
      <Hero />
      <AgentsSection />
      <TeamTwoFactor />
      <Showcase />
      <SecuritySection />
      <Features />
      <HowItWorks />
      <Pricing />
      <FAQ />
      <Footer />
    </div>
  )
}
