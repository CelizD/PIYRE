import { NextResponse, type NextRequest } from 'next/server';
import { newNonce, securityHeaders } from '../../packages/auth/src/http-security';

export function proxy(request: NextRequest) {
  const nonce = newNonce();
  const headers = securityHeaders(nonce, process.env.NODE_ENV === 'development');
  const upstream = new Headers(request.headers);
  upstream.set('Content-Security-Policy', headers['Content-Security-Policy']!);
  upstream.set('x-nonce', nonce);
  const response = NextResponse.next({ request: { headers: upstream } });
  for (const [key, value] of Object.entries(headers)) response.headers.set(key, value);
  return response;
}
export const config = { matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'] };
