/** Security headers for responses. Pure, so it is tested without a running server. */
export function securityHeaders(opts: { secure: boolean; servesApp: boolean }): Record<string, string> {
  const h: Record<string, string> = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Permissions-Policy": "camera=(self), clipboard-read=(self), clipboard-write=(self), microphone=(), geolocation=()",
  };
  // Only tell browsers "always use HTTPS" when this response really came over HTTPS.
  if (opts.secure) h["Strict-Transport-Security"] = "max-age=31536000";
  if (opts.servesApp) {
    // The app only needs: its own scripts, inline styles, Google Fonts, blob/data images (file previews), and its own API.
    h["Content-Security-Policy"] = [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com",
      "img-src 'self' blob: data:",
      "connect-src 'self'",
      "worker-src 'self'",
      "manifest-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join("; ");
  }
  return h;
}
