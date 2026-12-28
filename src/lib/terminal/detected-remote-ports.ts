export interface DetectedRemotePort {
  port: number;
  scheme: 'http' | 'https';
  detectedAt: number;
  processName?: string;
  source?: 'output' | 'helper';
  isBaseline?: boolean;
}

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_PATTERN = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

const URL_PORT_PATTERN =
  /\b(https?):\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})\b/gi;

const LISTEN_PORT_PATTERN =
  /\b(?:listening|running|serving(?:\s+http)?|started|bound)\s+(?:on|at)\s+(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\*|\[::1?\]|port)\s*:?\s*(\d{2,5})\b/gi;

const IGNORED_PORTS = new Set([22]);
const MAX_PENDING_LINE_LENGTH = 512;

function isForwardablePort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65_535 && !IGNORED_PORTS.has(port);
}

export function extractDetectedRemotePorts(
  rawText: string,
  now = Date.now(),
): DetectedRemotePort[] {
  const clean = rawText.replace(ANSI_ESCAPE_PATTERN, '');
  if (!clean) return [];

  const found = new Map<number, DetectedRemotePort>();

  URL_PORT_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_PORT_PATTERN.exec(clean)) !== null) {
    const scheme = match[1].toLowerCase() === 'https' ? 'https' : 'http';
    const port = Number(match[2]);
    if (isForwardablePort(port) && !found.has(port)) {
      found.set(port, { port, scheme, detectedAt: now });
    }
  }

  LISTEN_PORT_PATTERN.lastIndex = 0;
  while ((match = LISTEN_PORT_PATTERN.exec(clean)) !== null) {
    const port = Number(match[1]);
    if (isForwardablePort(port) && !found.has(port)) {
      found.set(port, { port, scheme: 'http', detectedAt: now });
    }
  }

  return [...found.values()];
}

export class RemotePortStreamScanner {
  private partialLine = '';
  private readonly seenPorts = new Set<number>();

  public reset(): void {
    this.partialLine = '';
    this.seenPorts.clear();
  }

  public push(chunk: string, now = Date.now()): DetectedRemotePort[] {
    if (!chunk) return [];
    const clean = chunk.replace(ANSI_ESCAPE_PATTERN, '');
    if (!clean) return [];

    const combined = `${this.partialLine}${clean}`;
    const lines = combined.split(/[\r\n]+/);
    const tail = lines.pop() ?? '';
    this.partialLine = tail.length > MAX_PENDING_LINE_LENGTH
      ? tail.slice(-MAX_PENDING_LINE_LENGTH)
      : tail;

    const detected: DetectedRemotePort[] = [];
    // Scan completed lines AND current tail so single-line dev server output without trailing \n still triggers.
    for (const segment of [...lines, this.partialLine]) {
      if (!segment) continue;
      for (const item of extractDetectedRemotePorts(segment, now)) {
        if (!this.seenPorts.has(item.port)) {
          this.seenPorts.add(item.port);
          detected.push(item);
        }
      }
    }
    return detected;
  }
}
