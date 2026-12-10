import { readFile } from 'node:fs/promises'
import {
  Agent as HttpAgent,
  request as httpRequest,
  type IncomingMessage,
  type RequestOptions as HttpRequestOptions
} from 'node:http'
import { rootCertificates } from 'node:tls'
import type { Duplex } from 'node:stream'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import { openHttpConnectTunnel } from '../../../../shared/network/websocket/http-connect-tunnel'

function decodeBody(response: IncomingMessage, chunks: Buffer[]): Promise<Buffer> {
  const raw = Buffer.concat(chunks)
  const enc = response.headers['content-encoding']?.trim().toLowerCase()
  if (!enc || raw.length === 0) {
    return Promise.resolve(raw)
  }
  const decoder =
    enc === 'gzip' || enc === 'x-gzip'
      ? createGunzip()
      : enc === 'deflate'
        ? createInflate()
        : enc === 'br'
          ? createBrotliDecompress()
          : null
  if (!decoder) {
    return Promise.resolve(raw)
  }
  return new Promise((resolve, reject) => {
    const out: Buffer[] = []
    decoder.on('data', (chunk: Buffer) => out.push(chunk))
    decoder.on('end', () => resolve(Buffer.concat(out)))
    decoder.on('error', reject)
    decoder.end(raw)
  })
}

/**
 * Send an HTTPS request through an HTTP CONNECT proxy while trusting an additional PEM CA bundle
 * (e.g. `NODE_EXTRA_CA_CERTS` configured in Reclaude's Claude `settings.json`).
 */
export async function fetchHttpsThroughProxyWithExtraCa(
  proxyUrlStr: string,
  extraCaCertsPath: string,
  targetUrlStr: string,
  init: RequestInit
): Promise<Response> {
  const extraCaPem = await readFile(extraCaCertsPath, 'utf8')
  const proxyUrl = new URL(proxyUrlStr)
  const targetUrl = new URL(targetUrlStr)
  const targetPort = targetUrl.port ? Number.parseInt(targetUrl.port, 10) : 443
  const signal = init.signal ?? undefined
  const ca = [...rootCertificates, extraCaPem]

  const socket = await new Promise<Duplex>((resolve, reject) => {
    openHttpConnectTunnel(
      {
        proxyUrl,
        isSecure: true,
        targetHost: targetUrl.hostname,
        targetPort,
        options: { ca, servername: targetUrl.hostname },
        signal
      },
      (err, stream) => {
        if (err || !stream) {
          reject(err ?? new Error('Proxy CONNECT tunnel failed'))
          return
        }
        resolve(stream)
      }
    )
  })

  const headers: Record<string, string> = { host: targetUrl.host }
  new Headers(init.headers).forEach((value, key) => {
    headers[key] = value
  })
  const bodyBuffer =
    typeof init.body === 'string'
      ? Buffer.from(init.body, 'utf8')
      : init.body instanceof Uint8Array
        ? Buffer.from(init.body)
        : undefined
  if (bodyBuffer && !headers['content-length']) {
    headers['content-length'] = String(bodyBuffer.byteLength)
  }

  return await new Promise<Response>((resolve, reject) => {
    const agent = new HttpAgent({ keepAlive: false })
    agent.createConnection = () => socket
    const reqOptions: HttpRequestOptions = {
      method: init.method ?? 'GET',
      host: targetUrl.hostname,
      port: targetPort,
      path: `${targetUrl.pathname}${targetUrl.search}`,
      headers,
      agent
    }
    const req = httpRequest(reqOptions, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('error', reject)
      res.on('end', () => {
        void decodeBody(res, chunks)
          .then((decoded) => {
            const responseHeaders = new Headers()
            for (let i = 0; i < res.rawHeaders.length; i += 2) {
              const name = res.rawHeaders[i]
              const value = res.rawHeaders[i + 1]
              if (name && value !== undefined) {
                responseHeaders.append(name, value)
              }
            }
            responseHeaders.delete('content-encoding')
            responseHeaders.delete('content-length')
            const status = res.statusCode ?? 0
            const body = status === 204 || status === 304 ? null : new Uint8Array(decoded)
            resolve(
              new Response(body, {
                status,
                statusText: res.statusMessage,
                headers: responseHeaders
              })
            )
          })
          .catch(reject)
      })
    })
    const onAbort = (): void => {
      const reason = signal?.reason instanceof Error ? signal.reason : new Error('Aborted')
      socket.destroy(reason)
      req.destroy(reason)
    }
    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    req.on('error', (error) => {
      signal?.removeEventListener('abort', onAbort)
      reject(error)
    })
    req.on('close', () => {
      signal?.removeEventListener('abort', onAbort)
      agent.destroy()
    })
    if (bodyBuffer) {
      req.write(bodyBuffer)
    }
    req.end()
  })
}
