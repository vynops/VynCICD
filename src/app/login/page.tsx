'use client'

import { useEffect, useState, FormEvent } from 'react'
import { useRouter } from 'next/navigation'
import { GitBranch, AlertCircle, Eye, EyeOff, Loader2, KeyRound } from 'lucide-react'
import { OIDC_ERROR_MESSAGES } from '@/lib/oidc-messages'

interface SsoProvider { enabled: boolean; displayName: string; passwordLoginAllowed: boolean }

export default function LoginPage() {
  const router = useRouter()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPw, setShowPw] = useState(false)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [sso, setSso] = useState<SsoProvider | null>(null)
  const [showPasswordForm, setShowPasswordForm] = useState(false)

  useEffect(() => {
    const code = new URLSearchParams(window.location.search).get('error')
    if (code) setError(OIDC_ERROR_MESSAGES[code] ?? OIDC_ERROR_MESSAGES.sso_failed ?? 'Single sign-on failed.')
    fetch('/api/auth/oidc/provider').then(r => r.ok ? r.json() : null).then(data => setSso(data)).catch(() => setSso(null))
  }, [])

  const ssoEnabled = Boolean(sso?.enabled)
  // Password login stays reachable as admin break-glass even when SSO-only mode is configured.
  const passwordVisible = !ssoEnabled || sso?.passwordLoginAllowed || showPasswordForm

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    setError('')
    setLoading(true)
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      })
      const data = await res.json() as { ok?: boolean; error?: string; mustChangePassword?: boolean }
      if (!res.ok) {
        setError(data.error ?? 'Login failed')
      } else {
        router.push(data.mustChangePassword ? '/change-password' : '/overview')
        router.refresh()
      }
    } catch {
      setError('Network error. Please try again.')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="min-h-screen bg-[#0b0f1a] flex items-center justify-center px-4">
      <div className="w-full max-w-sm">
        {/* Logo */}
        <div className="text-center mb-8">
          <div className="inline-flex items-center justify-center w-12 h-12 rounded-2xl bg-emerald-500/15 border border-emerald-500/30 mb-4">
            <GitBranch size={22} className="text-emerald-400" />
          </div>
          <h1 className="text-xl font-black text-white">
            Vyn<span className="text-emerald-400">CICD</span>
          </h1>
          <p className="text-sm text-slate-500 mt-1">AI-Powered CI/CD Platform</p>
        </div>

        {/* Form */}
        <form onSubmit={handleSubmit} className="bg-[#111827] border border-slate-800 rounded-2xl p-6 space-y-4">
          <h2 className="text-center text-lg font-bold text-white">Sign In</h2>
          {error && (
            <div className="flex items-center gap-2 p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-red-400 text-xs">
              <AlertCircle className="w-4 h-4 flex-shrink-0" />
              {error}
            </div>
          )}

          {ssoEnabled && (
            <>
              <a href="/api/auth/oidc/login"
                className="w-full py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-white font-bold text-sm transition-colors flex items-center justify-center gap-2">
                <KeyRound size={14} /> Sign in with {sso?.displayName || 'SSO'}
              </a>
              {passwordVisible ? (
                <div className="flex items-center gap-2 text-[11px] text-slate-600"><span className="flex-1 h-px bg-slate-800" />or use your password<span className="flex-1 h-px bg-slate-800" /></div>
              ) : (
                <button type="button" onClick={() => setShowPasswordForm(true)} className="w-full text-center text-[11px] text-slate-500 hover:text-slate-300">
                  Administrator password sign-in
                </button>
              )}
            </>
          )}

          {passwordVisible && <>
          <div>
            <label className="text-xs font-medium text-slate-400 block mb-1.5">Email</label>
            <input
              type="email" autoComplete="email" required
              value={email} onChange={e => setEmail(e.target.value)}
              placeholder="admin@vyncicd.local"
              className="w-full px-3 py-2.5 rounded-xl bg-slate-900 border border-slate-700 text-sm text-white placeholder-slate-600 focus:outline-none focus:border-emerald-500/60 focus:ring-1 focus:ring-emerald-500/20"
            />
          </div>

          <div>
            <label className="text-xs font-medium text-slate-400 block mb-1.5">Password</label>
            <div className="relative">
              <input
                type={showPw ? 'text' : 'password'} autoComplete="current-password" required
                value={password} onChange={e => setPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full px-3 py-2.5 pr-10 rounded-xl bg-slate-900 border border-slate-700 text-sm text-white placeholder-slate-600 focus:outline-none focus:border-emerald-500/60 focus:ring-1 focus:ring-emerald-500/20"
              />
              <button type="button" onClick={() => setShowPw(v => !v)}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300 transition-colors">
                {showPw ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
          </div>

          <button type="submit" disabled={loading}
            className="w-full py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-white font-bold text-sm transition-colors flex items-center justify-center gap-2">
            {loading ? <><Loader2 size={14} className="animate-spin" /> Signing in...</> : 'Sign In'}
          </button>
          </>}
        </form>

        <p className="text-center text-xs text-slate-600 mt-4">
          Part of the{' '}
          <a href="https://vynops.com/" target="_blank" rel="noopener noreferrer" className="text-emerald-500 hover:text-emerald-400 transition-colors">VynOps Suite</a>
        </p>
      </div>
    </div>
  )
}
