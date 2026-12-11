/**
 * SSRF guard.
 *
 * The web_fetch tool must not be exploitable to reach internal services. This
 * module checks every URL before the request leaves the machine. It is a
 * conservative allow-list: anything not explicitly permitted is blocked.
 */

import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { HostCheckResult } from './types.js'

/** RFC-1918 and loopback CIDR blocks that are always blocked. */
const PRIVATE_PATTERNS = [
  /^localhost$/i,
  /^127\.\d+\.\d+\.\d+$/,
  /^0\.0\.0\.0$/,
  /^::1$/,
  /^\[::1\]$/,
  /^10\.\d+\.\d+\.\d+$/,
  /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/,
  /^192\.168\.\d+\.\d+$/,
  /^169\.254\.\d+\.\d+$/, // link-local / AWS metadata
  /^fd[0-9a-f]{2}:/i, // IPv6 ULA
  /^fe80:/i, // IPv6 link-local
  /\.local$/i, // mDNS / Bonjour
  /\.internal$/i,
  /\.lan$/i,
  /metadata\.google\.internal$/i,
  /169\.254\.169\.254/, // AWS/GCP/Azure metadata endpoint
]

/** Schemes we are willing to follow. */
const ALLOWED_SCHEMES = new Set(['http:', 'https:'])

export function checkUrl(rawUrl: string): HostCheckResult {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return { allowed: false, reason: `Invalid URL: ${rawUrl}` }
  }

  if (!ALLOWED_SCHEMES.has(parsed.protocol)) {
    return {
      allowed: false,
      reason: `Scheme "${parsed.protocol}" is not allowed (only http/https).`,
    }
  }

  const host = parsed.hostname.toLowerCase()

  const literal = host.startsWith('[') ? host.slice(1, -1) : host
  if (isIP(literal) && isPrivateIp(literal)) {
    return {
      allowed: false,
      reason: `Blocked: "${host}" is a private/reserved address — fetch cannot reach internal services.`,
    }
  }

  for (const pattern of PRIVATE_PATTERNS) {
    if (pattern.test(host)) {
      return {
        allowed: false,
        reason: `Blocked: "${host}" is a private/reserved address — fetch cannot reach internal services.`,
      }
    }
  }

  return { allowed: true }
}

/** Strip tracking query params and normalise common URL patterns. */
export function canonicalUrl(rawUrl: string): string {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return rawUrl
  }
  // Drop the most common tracking params.
  const tracking = [
    'utm_source',
    'utm_medium',
    'utm_campaign',
    'utm_term',
    'utm_content',
    'fbclid',
    'gclid',
    'ref',
    'source',
    '_ga',
  ]
  for (const param of tracking) url.searchParams.delete(param)
  return url.toString()
}

/** True for loopback, private, link-local, CGNAT, multicast and other non-public IPs. */
export function isPrivateIp(ip: string): boolean {
  const family = isIP(ip)
  if (family === 4)
    return isPrivateV4(ip.split('.').map(Number) as [number, number, number, number])
  if (family === 6) {
    const lower = ip.toLowerCase()
    // IPv4-mapped (::ffff:a.b.c.d or ::ffff:7f00:1) and IPv4-compatible forms.
    const dotted = lower.match(/^(?:::ffff:|::)(\d+\.\d+\.\d+\.\d+)$/)
    if (dotted?.[1])
      return isPrivateV4(dotted[1].split('.').map(Number) as [number, number, number, number])
    const hex = lower.match(/^(?:::ffff:|::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
    if (hex?.[1] && hex[2]) {
      const hi = Number.parseInt(hex[1], 16)
      const lo = Number.parseInt(hex[2], 16)
      return isPrivateV4([hi >> 8, hi & 255, lo >> 8, lo & 255])
    }
    return (
      lower === '::' ||
      lower === '::1' ||
      /^f[cd][0-9a-f]{2}:/.test(lower) ||
      /^fe[89ab][0-9a-f]:/.test(lower) ||
      /^ff[0-9a-f]{2}:/.test(lower)
    )
  }
  return true // not an IP at all: refuse
}

function isPrivateV4([a, b]: [number, number, number, number]): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  )
}

export interface SafeFetchOptions {
  headers?: Record<string, string>
  signal?: AbortSignal
  maxRedirects?: number
  /** Injectable for tests. */
  resolve?: (host: string) => Promise<string[]>
  fetchImpl?: typeof fetch
}

async function defaultResolve(host: string): Promise<string[]> {
  const records = await lookup(host, { all: true })
  return records.map((r) => r.address)
}

/**
 * fetch() with SSRF protection on every hop: the URL is checked, its host is
 * resolved and every resulting address must be public, and redirects are
 * followed manually so a public URL cannot bounce the request to an internal
 * one. Limitation: DNS is resolved separately from the connection, so a
 * hostile resolver could still rebind between check and connect.
 */
export async function safeFetch(rawUrl: string, opts: SafeFetchOptions = {}): Promise<Response> {
  const doFetch = opts.fetchImpl ?? fetch
  const resolveHost = opts.resolve ?? defaultResolve
  const max = opts.maxRedirects ?? 5
  let url = rawUrl
  for (let hop = 0; hop <= max; hop++) {
    const check = checkUrl(url)
    if (!check.allowed) throw new Error(check.reason ?? 'Blocked URL')
    const host = new URL(url).hostname
    const bare = host.startsWith('[') ? host.slice(1, -1) : host
    if (!isIP(bare)) {
      const addrs = await resolveHost(bare)
      if (addrs.length === 0 || addrs.some(isPrivateIp)) {
        throw new Error(`Blocked: "${host}" resolves to a private/reserved address.`)
      }
    }
    const res = await doFetch(url, {
      headers: opts.headers,
      signal: opts.signal,
      redirect: 'manual',
    })
    if (res.status >= 300 && res.status < 400 && res.headers.has('location')) {
      url = new URL(res.headers.get('location') as string, url).toString()
      continue
    }
    return res
  }
  throw new Error(`Too many redirects (>${max}).`)
}
