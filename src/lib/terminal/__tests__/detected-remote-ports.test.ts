import { describe, expect, it } from 'vitest';
import {
  RemotePortStreamScanner,
  extractDetectedRemotePorts,
} from '../detected-remote-ports';

describe('detected-remote-ports', () => {
  it('extracts common dev server URLs and listening announcements while stripping ANSI codes', () => {
    const vite = extractDetectedRemotePorts('\x1b[32m  ➜  Local:   http://localhost:5173/\x1b[0m');
    expect(vite).toEqual([expect.objectContaining({ port: 5173, scheme: 'http' })]);

    const uvicorn = extractDetectedRemotePorts('INFO:     Uvicorn running on http://127.0.0.1:8000 (Press CTRL+C)');
    expect(uvicorn).toEqual([expect.objectContaining({ port: 8000, scheme: 'http' })]);

    const httpsApp = extractDetectedRemotePorts('Server listening on https://[::1]:8443');
    expect(httpsApp).toEqual([expect.objectContaining({ port: 8443, scheme: 'https' })]);

    const pythonHttp = extractDetectedRemotePorts('Serving HTTP on 0.0.0.0 port 8080 (http://0.0.0.0:8080/) ...');
    expect(pythonHttp).toEqual([expect.objectContaining({ port: 8080, scheme: 'http' })]);
  });

  it('ignores SSH port 22 and invalid ports', () => {
    expect(extractDetectedRemotePorts('Listening on 0.0.0.0:22')).toEqual([]);
    expect(extractDetectedRemotePorts('http://localhost:99999')).toEqual([]);
  });

  it('handles chunked PTY output across split reads and deduplicates per session', () => {
    const scanner = new RemotePortStreamScanner();
    expect(scanner.push('Ready at http://local')).toEqual([]);
    expect(scanner.push('host:3000/\r\n')).toEqual([
      expect.objectContaining({ port: 3000, scheme: 'http' }),
    ]);
    // Duplicate port announcement in same session is deduplicated
    expect(scanner.push('Reloaded http://127.0.0.1:3000/\r\n')).toEqual([]);
    // Different port is still reported
    expect(scanner.push('Admin listening on port 9090\r\n')).toEqual([
      expect.objectContaining({ port: 9090, scheme: 'http' }),
    ]);
  });
});
