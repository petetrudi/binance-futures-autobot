import type { NextFunction, Request, Response } from 'express';
import { createGzip, type Gzip } from 'node:zlib';

const COMPRESSIBLE_CONTENT_TYPE =
  /^(text\/|application\/(javascript|json|xml|wasm)|image\/svg\+xml)/i;
const MIN_COMPRESS_BYTES = 1024;

/**
 * Lightweight zero-dependency Express gzip middleware backed by Node's built-in zlib.
 * Properly propagates stream backpressure ('drain') so large express.static streams
 * never stall while shrinking JS, CSS, HTML, and JSON payloads over mobile networks.
 */
export function createGzipMiddleware() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const acceptEncoding = String(req.headers['accept-encoding'] ?? '');
    if (req.method === 'HEAD' || !/\bgzip\b/i.test(acceptEncoding)) {
      next();
      return;
    }

    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    let gzipStream: Gzip | null = null;
    let decided = false;

    const shouldCompress = (firstChunkSize: number): boolean => {
      if (res.statusCode === 204 || res.statusCode === 304) return false;
      if (res.getHeader('Content-Encoding')) return false;
      const contentType = String(res.getHeader('Content-Type') ?? '');
      if (!COMPRESSIBLE_CONTENT_TYPE.test(contentType)) return false;

      const rawLen = res.getHeader('Content-Length');
      const declaredLen =
        typeof rawLen === 'number'
          ? rawLen
          : typeof rawLen === 'string'
            ? Number(rawLen)
            : NaN;
      if (Number.isFinite(declaredLen)) {
        return declaredLen >= MIN_COMPRESS_BYTES;
      }
      return firstChunkSize >= MIN_COMPRESS_BYTES;
    };

    const initStream = (chunkSize: number): void => {
      decided = true;
      if (!shouldCompress(chunkSize)) return;

      res.removeHeader('Content-Length');
      res.setHeader('Content-Encoding', 'gzip');
      const prevVary = res.getHeader('Vary');
      if (!prevVary) {
        res.setHeader('Vary', 'Accept-Encoding');
      } else if (!String(prevVary).toLowerCase().includes('accept-encoding')) {
        res.setHeader('Vary', `${String(prevVary)}, Accept-Encoding`);
      }

      const gz = createGzip({ level: 6 });
      gzipStream = gz;

      gz.on('data', (chunk: Buffer) => {
        if (!origWrite(chunk)) {
          gz.pause();
          res.socket?.once('drain', () => {
            if (!gz.destroyed) gz.resume();
          });
        }
      });

      // Forward zlib drain events to res so piped ReadStreams (express.static) resume
      gz.on('drain', () => {
        res.emit('drain');
      });

      gz.on('end', () => {
        origEnd();
      });

      gz.on('error', () => {
        if (!res.writableEnded) origEnd();
      });

      res.on('close', () => {
        if (!res.writableEnded && !gz.destroyed) {
          gz.destroy();
        }
      });
    };

    const chunkByteLength = (chunk: unknown, encoding?: BufferEncoding): number => {
      if (!chunk) return 0;
      if (Buffer.isBuffer(chunk)) return chunk.length;
      if (typeof chunk === 'string') return Buffer.byteLength(chunk, encoding ?? 'utf8');
      if (chunk instanceof Uint8Array) return chunk.byteLength;
      return 0;
    };

    res.write = ((
      chunk: unknown,
      encodingOrCb?: BufferEncoding | ((error: Error | null | undefined) => void),
      cb?: (error: Error | null | undefined) => void,
    ): boolean => {
      const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
      if (!decided) {
        initStream(chunkByteLength(chunk, encoding));
      }
      if (gzipStream) {
        if (typeof encodingOrCb === 'function') {
          return gzipStream.write(chunk as Uint8Array | string, encodingOrCb);
        }
        return encoding
          ? gzipStream.write(chunk as string, encoding, cb)
          : gzipStream.write(chunk as Uint8Array | string, cb);
      }
      return (origWrite as (...args: unknown[]) => boolean)(chunk, encodingOrCb, cb);
    }) as Response['write'];

    res.end = ((
      chunk?: unknown,
      encodingOrCb?: BufferEncoding | (() => void),
      cb?: () => void,
    ): Response => {
      const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
      const doneCb = typeof encodingOrCb === 'function' ? encodingOrCb : cb;

      if (!decided) {
        initStream(chunkByteLength(chunk, encoding));
      }
      if (gzipStream) {
        if (chunk !== undefined && typeof chunk !== 'function') {
          if (encoding) {
            gzipStream.end(chunk as string, encoding, doneCb);
          } else {
            gzipStream.end(chunk as Uint8Array | string, doneCb);
          }
        } else {
          gzipStream.end(doneCb);
        }
        return res;
      }
      return (origEnd as (...args: unknown[]) => Response)(chunk, encodingOrCb, cb);
    }) as Response['end'];

    next();
  };
}
