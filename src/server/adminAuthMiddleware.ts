import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';

export interface AdminJwtPayload {
  role: string;
  username?: string;
  iat?: number;
  exp?: number;
}

export function parseCookies(cookieHeader?: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;
  cookieHeader.split(';').forEach((cookie) => {
    const trimmed = cookie.trim();
    if (!trimmed) return;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) return;
    const name = trimmed.slice(0, eqIdx).trim();
    const rawValue = trimmed.slice(eqIdx + 1).trim();
    if (name) {
      try {
        cookies[name] = decodeURIComponent(rawValue);
      } catch {
        cookies[name] = rawValue;
      }
    }
  });
  return cookies;
}

/**
 * Strict server-side Admin / Staff Authorization Middleware.
 * - Enforces cryptographically signed JWT in admin_token cookie or Authorization header.
 * - Rejects fallback JWT secrets ('fallback_secret', 'change_me'), short secrets (< 32 chars), and missing process.env.JWT_SECRET.
 * - Protects state-changing requests against CSRF (including Origin: null and malformed Origin/Referer).
 * - Ignores untrusted x-user-role and body parameters.
 */
export function adminAuthMiddleware(requiredRole: 'super_user' | 'admin' | 'moderator' = 'admin') {
  return (req: Request, res: Response, next: NextFunction) => {
    const secret = process.env.JWT_SECRET;
    if (
      !secret ||
      secret.trim().length < 32 ||
      secret === 'fallback_secret' ||
      secret === 'change_me'
    ) {
      return res.status(500).json({
        success: false,
        error: 'Server authentication misconfigured. Admin JWT_SECRET is missing, weak, or set to an unsafe default.',
      });
    }

    const cookies = parseCookies(req.headers.cookie);
    const token =
      cookies['admin_token'] ||
      (req.headers.authorization?.startsWith('Bearer ')
        ? req.headers.authorization.split(' ')[1]
        : undefined);

    if (!token) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: Admin authentication required. Missing admin_token cookie.',
      });
    }

    // CSRF Protection for state-changing requests authenticated via cookies
    if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method) && cookies['admin_token']) {
      const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
      if (secFetchSite === 'cross-site') {
        return res.status(403).json({
          success: false,
          error: 'Forbidden: Cross-site request rejected (CSRF protection failed).',
        });
      }

      const originHeader = req.headers.origin;
      const refererHeader = req.headers.referer;
      const host = req.headers.host;

      if (originHeader !== undefined) {
        if (typeof originHeader !== 'string' || originHeader.trim().toLowerCase() === 'null') {
          return res.status(403).json({
            success: false,
            error: 'Forbidden: Untrusted or null Origin rejected (CSRF protection failed).',
          });
        }
        try {
          const parsedOrigin = new URL(originHeader);
          if (
            (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') ||
            (host && parsedOrigin.host !== host)
          ) {
            return res.status(403).json({
              success: false,
              error: 'Forbidden: Cross-site Origin rejected (CSRF protection failed).',
            });
          }
        } catch {
          return res.status(403).json({
            success: false,
            error: 'Forbidden: Malformed Origin rejected (CSRF protection failed).',
          });
        }
      } else if (refererHeader !== undefined) {
        if (typeof refererHeader !== 'string' || !refererHeader.trim()) {
          return res.status(403).json({
            success: false,
            error: 'Forbidden: Invalid Referer rejected (CSRF protection failed).',
          });
        }
        try {
          const parsedReferer = new URL(refererHeader);
          if (
            (parsedReferer.protocol !== 'http:' && parsedReferer.protocol !== 'https:') ||
            (host && parsedReferer.host !== host)
          ) {
            return res.status(403).json({
              success: false,
              error: 'Forbidden: Cross-site Referer rejected (CSRF protection failed).',
            });
          }
        } catch {
          return res.status(403).json({
            success: false,
            error: 'Forbidden: Malformed Referer rejected (CSRF protection failed).',
          });
        }
      }
    }

    try {
      const decoded = jwt.verify(token, secret, {
        algorithms: ['HS256'],
        issuer: 'chatlustora-auth',
        audience: 'chatlustora-admin',
      }) as AdminJwtPayload;

      if (!decoded || !decoded.role) {
        return res.status(401).json({
          success: false,
          error: 'Unauthorized: Invalid token claims.',
        });
      }

      if (requiredRole === 'super_user' && decoded.role !== 'super_user') {
        return res.status(403).json({
          success: false,
          error: 'Forbidden: Super User privileges required.',
        });
      }

      if (requiredRole === 'admin' && decoded.role !== 'admin' && decoded.role !== 'super_user') {
        return res.status(403).json({
          success: false,
          error: 'Forbidden: Admin privileges required.',
        });
      }

      if (
        requiredRole === 'moderator' &&
        decoded.role !== 'admin' &&
        decoded.role !== 'moderator' &&
        decoded.role !== 'super_user'
      ) {
        return res.status(403).json({
          success: false,
          error: 'Forbidden: Staff privileges required.',
        });
      }

      // Attach verified admin claims onto request object
      (req as any).adminUser = decoded;
      next();
    } catch (err) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: Session expired or invalid admin token.',
      });
    }
  };
}
