import type { ConnectionProfile, JumpHostConfig } from '@/types';

const SAFE_SHELL_TOKEN = /^[A-Za-z0-9_@%+=:,./[\]-]+$/;

function quoteShellArg(value: string): string {
  if (value.length > 0 && SAFE_SHELL_TOKEN.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function formatHostForPort(host: string): string {
  const trimmed = host.trim();
  if (trimmed.includes(':') && !trimmed.startsWith('[')) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

function formatJumpHostSpec(jumpHost: JumpHostConfig): string | null {
  const host = jumpHost.host.trim();
  if (!host) return null;
  const userPrefix = jumpHost.username.trim() ? `${jumpHost.username.trim()}@` : '';
  const hasCustomPort = Number.isInteger(jumpHost.port) && jumpHost.port > 0 && jumpHost.port !== 22;
  if (hasCustomPort) {
    return `${userPrefix}${formatHostForPort(host)}:${jumpHost.port}`;
  }
  return `${userPrefix}${host}`;
}

export function formatConnectionHost(profile: Pick<ConnectionProfile, 'host'>): string {
  return profile.host.trim();
}

export function formatConnectionAddress(
  profile: Pick<ConnectionProfile, 'username' | 'host' | 'port'>,
): string {
  const host = formatHostForPort(profile.host);
  const username = profile.username.trim();
  const target = username ? `${username}@${host}` : host;
  return `${target}:${profile.port}`;
}

export function formatConnectionSshCommand(
  profile: Pick<ConnectionProfile, 'username' | 'host' | 'port' | 'jumpHost'>,
): string {
  const parts: string[] = ['ssh'];
  const jumpSpec = profile.jumpHost ? formatJumpHostSpec(profile.jumpHost) : null;
  if (jumpSpec) {
    parts.push('-J', quoteShellArg(jumpSpec));
  }
  if (Number.isInteger(profile.port) && profile.port > 0 && profile.port !== 22) {
    parts.push('-p', String(profile.port));
  }
  const host = profile.host.trim();
  const username = profile.username.trim();
  const target = username ? `${username}@${host}` : host;
  parts.push(quoteShellArg(target));
  return parts.join(' ');
}

export interface ConnectionSummaryLabels {
  readonly name: string;
  readonly host: string;
  readonly port: string;
  readonly username: string;
  readonly address: string;
  readonly sshCommand: string;
  readonly auth: string;
  readonly authValue: string;
  readonly jumpHost: string;
  readonly group: string;
  readonly groupValue?: string | null;
  readonly tags: string;
  readonly notes: string;
}

export function formatConnectionSummary(
  profile: Pick<
    ConnectionProfile,
    'name' | 'host' | 'port' | 'username' | 'jumpHost' | 'tags' | 'notes'
  >,
  labels: ConnectionSummaryLabels,
): string {
  const host = formatConnectionHost(profile);
  const displayName = profile.name.trim() || host;
  const username = profile.username.trim();
  const lines: string[] = [
    `${labels.name}: ${displayName}`,
    `${labels.host}: ${host}`,
    `${labels.port}: ${profile.port}`,
  ];
  if (username) {
    lines.push(`${labels.username}: ${username}`);
  }
  lines.push(`${labels.address}: ${formatConnectionAddress(profile)}`);
  lines.push(`${labels.sshCommand}: ${formatConnectionSshCommand(profile)}`);
  lines.push(`${labels.auth}: ${labels.authValue}`);

  const jumpSpec = profile.jumpHost ? formatJumpHostSpec(profile.jumpHost) : null;
  if (jumpSpec) {
    lines.push(`${labels.jumpHost}: ${jumpSpec}`);
  }
  const groupValue = labels.groupValue?.trim();
  if (groupValue) {
    lines.push(`${labels.group}: ${groupValue}`);
  }
  const tags = (profile.tags ?? []).map((tag) => tag.trim()).filter(Boolean);
  if (tags.length > 0) {
    lines.push(`${labels.tags}: ${tags.join(', ')}`);
  }
  const notes = profile.notes?.trim();
  if (notes) {
    lines.push(`${labels.notes}: ${notes}`);
  }
  return lines.join('\n');
}
