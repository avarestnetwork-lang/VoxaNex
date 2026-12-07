import React, { createContext, useContext, useState, useEffect } from 'react';
import { useRouter } from '../../context/RouterContext';
import { Lock, Loader2, Shield } from 'lucide-react';
import type { AdminSessionUser } from '../../types';

interface AdminSessionContextValue {
  adminUser: AdminSessionUser | null;
}

const AdminSessionContext = createContext<AdminSessionContextValue>({ adminUser: null });

export const useAdminSession = (): AdminSessionContextValue => useContext(AdminSessionContext);

interface AdminRouteGuardProps {
  children: React.ReactNode;
}

export const AdminRouteGuard: React.FC<AdminRouteGuardProps> = ({ children }) => {
  const { navigate } = useRouter();
  const [checking, setChecking] = useState(true);
  const [authorized, setAuthorized] = useState(false);
  const [adminUser, setAdminUser] = useState<AdminSessionUser | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    let isMounted = true;
    const verifyAdminSession = async () => {
      try {
        const res = await fetch('/api/admin/me', {
          credentials: 'same-origin',
          cache: 'no-store',
        });
        if (!isMounted) return;

        if (res.ok) {
          const data = (await res.json().catch(() => ({}))) as {
            success?: boolean;
            user?: AdminSessionUser;
          };
          if (data.success && data.user?.role === 'admin') {
            setAdminUser({
              username: data.user.username || 'Admin',
              role: 'admin',
              sessionStatus: data.user.sessionStatus || 'active',
              issuedAt: data.user.issuedAt,
              expiresAt: data.user.expiresAt,
            });
            setAuthorized(true);
          } else if (data.success && data.user?.role === 'super_user') {
            navigate('/super-user/dashboard');
            return;
          } else {
            setAuthorized(false);
            setAdminUser(null);
            navigate('/user/login');
          }
        } else {
          setAuthorized(false);
          setAdminUser(null);
          if (res.status === 401 || res.status === 403) {
            navigate('/user/login');
          } else {
            setErrorMsg('Unable to verify administrator session.');
          }
        }
      } catch {
        if (!isMounted) return;
        setAuthorized(false);
        setAdminUser(null);
        setErrorMsg('Network error while checking authorization status.');
      } finally {
        if (isMounted) {
          setChecking(false);
        }
      }
    };

    verifyAdminSession();
    return () => {
      isMounted = false;
    };
  }, [navigate]);

  if (checking) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center p-6 bg-[#080D18] text-slate-100">
        <div className="flex items-center gap-3 px-6 py-4 bg-[#0D1526] border border-slate-800/80 rounded-lg">
          <Loader2 className="w-4 h-4 text-violet-400 animate-spin" />
          <span className="text-xs font-mono text-slate-300">
            Verifying Administrator Session...
          </span>
        </div>
      </div>
    );
  }

  if (!authorized || !adminUser) {
    return (
      <div className="min-h-screen flex items-center justify-center p-6 bg-[#080D18] text-slate-100">
        <div className="max-w-md w-full p-8 bg-[#0D1526] border border-rose-900/50 rounded-lg text-center space-y-4">
          <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded border border-rose-800/60 bg-rose-950/50 text-rose-300 text-[11px] font-mono">
            <Shield className="w-3.5 h-3.5" />
            <span>ADMIN ACCESS REQUIRED</span>
          </div>
          <div className="w-11 h-11 rounded-lg bg-rose-950/70 text-rose-400 flex items-center justify-center mx-auto border border-rose-800/60">
            <Lock className="w-5 h-5" />
          </div>
          <h2 className="text-lg font-bold text-white">Access Denied</h2>
          <p className="text-xs text-slate-400 leading-relaxed">
            {errorMsg || 'You must authenticate with a verified administrator session to enter this control center.'}
          </p>
          <div className="pt-2">
            <button
              type="button"
              onClick={() => navigate('/user/login')}
              className="px-5 py-2.5 bg-violet-600 hover:bg-violet-500 text-white font-semibold text-xs rounded-lg transition-colors cursor-pointer"
            >
              Sign In to Account
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <AdminSessionContext.Provider value={{ adminUser }}>
      {children}
    </AdminSessionContext.Provider>
  );
};
