import React, { useState } from 'react';
import { useRouter } from '../context/RouterContext';
import { Shield, Lock, User, Key, AlertTriangle, ArrowRight } from 'lucide-react';

export const AdminLoginPage: React.FC = () => {
  const { navigate } = useRouter();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!username.trim() || !password) {
      setError('Username and password are required.');
      return;
    }

    setLoading(true);
    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          username: username.trim(),
          password,
        }),
      });

      const data = (await res.json().catch(() => ({}))) as {
        success?: boolean;
        error?: string;
        user?: { username?: string; role?: string };
      };
      setPassword('');

      if (!res.ok || !data.success) {
        setError(data.error || 'Authentication failed. Invalid administrator credentials.');
      } else {
        if (data.user?.role === 'super_user') {
          navigate('/super-user/dashboard');
        } else if (data.user?.role === 'moderator') {
          navigate('/moderator/dashboard');
        } else {
          navigate('/admin/dashboard');
        }
      }
    } catch {
      setPassword('');
      setError('Connection error. Unable to reach authentication server.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center px-4 py-12 bg-[#080D18] text-slate-100">
      <div className="w-full max-w-md space-y-7 p-8 bg-[#0D1526] border border-slate-800/90 rounded-lg">
        <div className="space-y-3">
          <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded bg-violet-950/60 border border-violet-700/50 text-violet-300 text-[11px] font-mono font-semibold">
            <Shield className="w-3.5 h-3.5 text-violet-400" />
            <span>CHATLUSTORA OPS CONSOLE</span>
          </div>
          <h1 className="text-xl font-bold tracking-tight text-white">
            Administrator Sign In
          </h1>
          <p className="text-xs text-slate-400 leading-relaxed">
            Restricted governance and platform control console. Authenticated administrators only; all session events are recorded in immutable audit logs.
          </p>
        </div>

        {error && (
          <div className="p-3.5 rounded-lg bg-rose-950/50 border border-rose-800/70 text-rose-200 text-xs flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <div className="leading-relaxed">{error}</div>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <label className="block text-[11px] font-semibold text-slate-300 uppercase tracking-wider">
              Administrator Username
            </label>
            <div className="relative">
              <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-500">
                <User className="w-4 h-4" />
              </div>
              <input
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="Enter administrator username"
                required
                autoComplete="username"
                className="w-full pl-10 pr-4 py-2.5 bg-[#080D18] border border-slate-700/80 rounded-lg text-xs text-white placeholder-slate-500 focus:outline-none focus:border-violet-500 focus:ring-1 focus:ring-violet-500 transition-colors"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="block text-[11px] font-semibold text-slate-300 uppercase tracking-wider">
              Administrator Password
            </label>
            <div className="relative">
              <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-500">
                <Key className="w-4 h-4" />
              </div>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter password"
                required
                autoComplete="current-password"
                className="w-full pl-10 pr-4 py-2.5 bg-[#080D18] border border-slate-700/80 rounded-lg text-xs text-white placeholder-slate-500 focus:outline-none focus:border-violet-500 focus:ring-1 focus:ring-violet-500 transition-colors"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={loading}
            className="w-full py-2.5 px-4 rounded-lg bg-violet-600 hover:bg-violet-500 text-white font-semibold text-xs tracking-wide flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-50"
          >
            {loading ? (
              <span>Authenticating Session...</span>
            ) : (
              <>
                <span>Authenticate & Open Console</span>
                <ArrowRight className="w-4 h-4" />
              </>
            )}
          </button>
        </form>

        <div className="pt-4 border-t border-slate-800/80 flex flex-col items-center gap-2 text-[11px] text-slate-500">
          <div className="flex items-center gap-2">
            <Lock className="w-3.5 h-3.5 text-slate-500 shrink-0" />
            <span>HttpOnly strict session cookies with cryptographic HMAC verification</span>
          </div>
          <button
            type="button"
            onClick={() => navigate('/user/login')}
            className="text-violet-400 hover:text-violet-300 hover:underline pt-1 cursor-pointer transition-colors"
          >
            Looking for public or member login? Go to Unified User Login
          </button>
        </div>
      </div>
    </div>
  );
};
