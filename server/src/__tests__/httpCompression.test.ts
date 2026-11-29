import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import express from 'express';
import { describe, expect, it } from 'vitest';
import { createGzipMiddleware } from '../http/compression.js';

function fetchRaw(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method: 'GET', headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('HTTP Gzip compression middleware (node:zlib)', () => {
  it('compresses large JSON/JS responses when Accept-Encoding includes gzip and skips small ones', async () => {
    const app = express();
    app.use(createGzipMiddleware());

    const largePayload = { items: Array.from({ length: 120 }, (_, i) => ({ id: i, symbol: `COIN${i}USDT`, score: 50 + (i % 40) })) };
    app.get('/large', (_req, res) => res.json(largePayload));
    app.get('/small', (_req, res) => res.json({ ok: true }));

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');

    try {
      const gzipped = await fetchRaw(addr.port, '/large', { 'Accept-Encoding': 'gzip, deflate' });
      expect(gzipped.status).toBe(200);
      expect(gzipped.headers['content-encoding']).toBe('gzip');
      expect(String(gzipped.headers.vary ?? '')).toMatch(/accept-encoding/i);
      const decoded = JSON.parse(gunzipSync(gzipped.body).toString('utf8'));
      expect(decoded).toEqual(largePayload);
      expect(gzipped.body.length).toBeLessThan(JSON.stringify(largePayload).length * 0.45);

      const plain = await fetchRaw(addr.port, '/large', { 'Accept-Encoding': 'identity' });
      expect(plain.headers['content-encoding']).toBeUndefined();
      expect(JSON.parse(plain.body.toString('utf8'))).toEqual(largePayload);

      const small = await fetchRaw(addr.port, '/small', { 'Accept-Encoding': 'gzip' });
      expect(small.headers['content-encoding']).toBeUndefined();
      expect(JSON.parse(small.body.toString('utf8'))).toEqual({ ok: true });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('streams large (>250KB) express.static JS assets cleanly without backpressure drain stall', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gzip-static-'));
    const assetsDir = path.join(tmpDir, 'assets');
    fs.mkdirSync(assetsDir, { recursive: true });
    const bigJs = `export const data = ${JSON.stringify(Array.from({ length: 4000 }, (_, i) => `item_${i}_${'x'.repeat(50)}`))};\n`;
    expect(Buffer.byteLength(bigJs)).toBeGreaterThan(250_000);
    fs.writeFileSync(path.join(assetsDir, 'bundle-abc123.js'), bigJs, 'utf8');

    const app = express();
    app.use(createGzipMiddleware());
    app.use(
      express.static(tmpDir, {
        setHeaders: (res, fp) => {
          if (fp.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      }),
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');

    try {
      const resp = await fetchRaw(addr.port, '/assets/bundle-abc123.js', {
        'Accept-Encoding': 'gzip',
      });
      expect(resp.status).toBe(200);
      expect(resp.headers['content-encoding']).toBe('gzip');
      expect(resp.headers['cache-control']).toContain('immutable');
      expect(gunzipSync(resp.body).toString('utf8')).toBe(bigJs);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 4000);
});
