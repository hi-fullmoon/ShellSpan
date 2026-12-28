import type {
  AuthMethod,
  ConnectionProfile,
  JumpHostConfig,
  OpenSshConfigHost,
  PortForwardRule,
  ProfileSyncSource,
  SshTransportMode,
} from '@/types';
import { redactTerminalSecrets } from '@/lib/terminal/terminal-output-buffer';

export interface ConnectionImportCandidate {
  id: string;
  source: 'openssh' | 'shellspan';
  name: string;
  host: string;
  port: number;
  username: string;
  authMethod: AuthMethod;
  identityFile?: string;
  jumpHost?: Omit<JumpHostConfig, 'password' | 'keychainKeyId' | 'privateKeyData' | 'passphrase'>;
  transportMode?: SshTransportMode;
  opensshAlias?: string;
  compatibilityReasons?: string[];
  group?: string;
  tags?: string[];
  favorite?: boolean;
  notes?: string;
  portForwards?: PortForwardRule[];
  warnings: string[];
}

export interface ConnectionImportPreview extends ConnectionImportCandidate {
  conflict: boolean;
}

interface ConnectionImportDependencies {
  readTextFile: (path: string) => Promise<string>;
  addKey: (key: {
    label: string;
    kind: 'keyFile';
    privateKey: string;
  }) => Promise<{ id: string }>;
  removeKey: (id: string) => Promise<unknown>;
  addProfile: (
    profile: Omit<ConnectionProfile, 'id' | 'createdAt' | 'updatedAt'>,
  ) => Promise<{ id: string }>;
  removeProfile: (id: string) => Promise<unknown>;
  onRollbackError?: (resource: 'profile' | 'key', id: string, error: unknown) => void;
}

export const OPENSSH_SYNC_GROUP = 'SSH Config';

export function isOpenSshSyncGroup(group: string | undefined): boolean {
  return group?.trim() === OPENSSH_SYNC_GROUP;
}

export function formatConnectionGroupLabel(
  group: string | undefined,
  openSshGroupLabel: string,
): string {
  const trimmed = group?.trim() ?? '';
  if (!trimmed) return '';
  return isOpenSshSyncGroup(trimmed) ? openSshGroupLabel : trimmed;
}

export interface OpenSshSyncDependencies {
  existingProfiles: ConnectionProfile[];
  addProfile: (
    profile: Omit<ConnectionProfile, 'id' | 'createdAt' | 'updatedAt'>,
  ) => Promise<{ id: string }>;
  updateProfile: (
    id: string,
    updates: Partial<Omit<ConnectionProfile, 'id' | 'createdAt' | 'updatedAt'>>,
  ) => Promise<void>;
  removeProfile: (id: string) => Promise<unknown>;
  onRollbackError?: (resource: 'profile' | 'key', id: string, error: unknown) => void;
}

export interface OpenSshSyncResult {
  addedIds: string[];
  updatedIds: string[];
  unchangedIds: string[];
  skippedNames: string[];
  removedAliases: string[];
}

export interface ConnectionImportResult {
  profileIds: string[];
  keyIds: string[];
}

interface SshBlock {
  aliases: string[];
  options: Map<string, string>;
}

function tokenize(value: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (quote) {
      if (char === quote) quote = undefined;
      else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '=' && ((tokens.length === 0 && current) || (tokens.length === 1 && !current))) {
      if (current) {
        tokens.push(current);
        current = '';
      }
    } else if (/\s/.test(char)) {
      if (current) tokens.push(current);
      current = '';
    } else if (char === '#') {
      break;
    } else {
      current += char;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function matchesOpenSshPattern(alias: string, pattern: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`).test(alias);
}

function blockAppliesToAlias(patterns: string[], alias: string): boolean {
  let matchedPositive = false;
  for (const pattern of patterns) {
    if (pattern.startsWith('!')) {
      if (matchesOpenSshPattern(alias, pattern.slice(1))) return false;
    } else if (matchesOpenSshPattern(alias, pattern)) {
      matchedPositive = true;
    }
  }
  return matchedPositive;
}

function parsePort(value: string | undefined, fallback = 22): number {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : fallback;
}

function parseProxyJump(value: string | undefined): ConnectionImportCandidate['jumpHost'] {
  if (!value || value.toLowerCase() === 'none' || value.includes(',')) return undefined;
  let target = value;
  let username = '';
  const at = target.lastIndexOf('@');
  if (at >= 0) {
    username = target.slice(0, at);
    target = target.slice(at + 1);
  }
  let host = target;
  let port = 22;
  const bracketed = /^\[([^\]]+)](?::(\d+))?$/.exec(target);
  if (bracketed) {
    host = bracketed[1];
    port = parsePort(bracketed[2]);
  } else {
    const colon = target.lastIndexOf(':');
    if (colon > 0 && target.indexOf(':') === colon) {
      host = target.slice(0, colon);
      port = parsePort(target.slice(colon + 1));
    }
  }
  if (!host || !username) return undefined;
  return { host, port, username, authMethod: 'password' };
}

export function parseOpenSshConfig(content: string): ConnectionImportCandidate[] {
  const globals = new Map<string, string>();
  const blocks: SshBlock[] = [];
  let current: SshBlock | undefined;
  let inUnsupportedMatch = false;
  let sawMatchBlock = false;

  for (const rawLine of content.replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
    const tokens = tokenize(rawLine.trim());
    if (tokens.length < 2) continue;
    const key = tokens[0].toLowerCase();
    const value = tokens.slice(1).join(' ');
    if (key === 'host') {
      inUnsupportedMatch = false;
      current = { aliases: tokens.slice(1), options: new Map() };
      blocks.push(current);
      continue;
    }
    if (key === 'match') {
      inUnsupportedMatch = true;
      sawMatchBlock = true;
      current = undefined;
      continue;
    }
    if (inUnsupportedMatch) continue;
    const target = current?.options ?? globals;
    // OpenSSH uses the first obtained value for these scalar options.
    if (!target.has(key)) target.set(key, value);
  }

  const concreteAliases: string[] = [];
  const seenAliases = new Set<string>();
  for (const block of blocks) {
    for (const alias of block.aliases) {
      if (alias.startsWith('!') || /[?*]/.test(alias) || seenAliases.has(alias)) continue;
      seenAliases.add(alias);
      concreteAliases.push(alias);
    }
  }

  const candidates: ConnectionImportCandidate[] = [];
  for (const alias of concreteAliases) {
    const options = new Map(globals);
    for (const block of blocks) {
      if (!blockAppliesToAlias(block.aliases, alias)) continue;
      for (const [key, value] of block.options) {
        if (!options.has(key)) options.set(key, value);
      }
    }
    const host = options.get('hostname') ?? alias;
    const username = options.get('user') ?? '';
    if (!host || !username) continue;
    const rawIdentityFile = options.get('identityfile');
    const identityFile = rawIdentityFile && rawIdentityFile.toLowerCase() !== 'none'
      ? rawIdentityFile
      : undefined;
    const proxyJumpValue = options.get('proxyjump');
    const jumpHost = parseProxyJump(proxyJumpValue);
    const warnings: string[] = [];
    const compatibilityReasons: string[] = [];
    if (proxyJumpValue && !jumpHost && proxyJumpValue.toLowerCase() !== 'none') {
      warnings.push('unsupported-proxy-jump');
      compatibilityReasons.push('multi-hop-proxy-jump');
    }
    const proxyCommandValue = options.get('proxycommand');
    if (proxyCommandValue && proxyCommandValue.toLowerCase() !== 'none') {
      compatibilityReasons.push('proxy-command');
    }
    if (options.get('gssapiauthentication')?.toLowerCase() === 'yes') {
      compatibilityReasons.push('gssapi-auth');
    }
    const lowerIdentity = identityFile?.toLowerCase() ?? '';
    const securityKeyProvider = options.get('securitykeyprovider');
    if (
      lowerIdentity.includes('_sk')
      || lowerIdentity.includes('-sk')
      || (securityKeyProvider && securityKeyProvider.toLowerCase() !== 'none')
    ) {
      compatibilityReasons.push('hardware-security-key');
    }
    const identityAgent = options.get('identityagent');
    if (identityAgent && identityAgent.toLowerCase() !== 'none') {
      compatibilityReasons.push('identity-agent');
    }
    const controlMaster = options.get('controlmaster');
    if (controlMaster && controlMaster.toLowerCase() !== 'no') {
      compatibilityReasons.push('control-master');
    }
    if (sawMatchBlock) {
      compatibilityReasons.push('match-block');
    }
    const recommendsSystemOpenSsh = compatibilityReasons.some((reason) => (
      reason === 'proxy-command'
      || reason === 'multi-hop-proxy-jump'
      || reason === 'gssapi-auth'
      || reason === 'hardware-security-key'
      || reason === 'identity-agent'
    ));
    candidates.push({
      id: `openssh:${alias}`,
      source: 'openssh',
      name: alias,
      host,
      port: parsePort(options.get('port')),
      username,
      authMethod: recommendsSystemOpenSsh ? 'auto' : (identityFile ? 'key' : 'password'),
      identityFile: recommendsSystemOpenSsh ? undefined : identityFile,
      jumpHost,
      ...(recommendsSystemOpenSsh
        ? { transportMode: 'systemOpenSsh' as const, opensshAlias: alias }
        : {}),
      ...(compatibilityReasons.length > 0 ? { compatibilityReasons } : {}),
      warnings,
    });
  }
  return candidates;
}

interface ExportedProfile {
  name: string;
  host: string;
  port: number;
  username: string;
  authMethod: AuthMethod;
  jumpHost?: ConnectionImportCandidate['jumpHost'];
  group?: string;
  tags?: string[];
  favorite?: boolean;
  notes?: string;
  portForwards?: PortForwardRule[];
}

function cleanOptionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function cleanTags(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((tag): tag is string => typeof tag === 'string')
      .map((tag) => tag.trim()).filter(Boolean))]
    : [];
}

function sanitizeExportedJumpHost(value: unknown): ConnectionImportCandidate['jumpHost'] {
  if (!value || typeof value !== 'object') return undefined;
  const jump = value as Record<string, unknown>;
  const allowed = new Set(['host', 'port', 'username', 'authMethod']);
  if (!Object.keys(jump).every((key) => allowed.has(key))) return undefined;
  if (
    typeof jump.host !== 'string'
    || typeof jump.username !== 'string'
    || !jump.host.trim()
    || !jump.username.trim()
    || !isAuthMethod(jump.authMethod)
  ) return undefined;
  return {
    host: jump.host,
    port: parsePort(String(jump.port ?? 22)),
    username: jump.username,
    authMethod: jump.authMethod,
  };
}

function isAuthMethod(value: unknown): value is AuthMethod {
  return (
    value === 'auto'
    || value === 'password'
    || value === 'key'
    || value === 'agent'
    || value === 'keyboardInteractive'
  );
}

function sanitizePortForwardRules(value: unknown): PortForwardRule[] {
  if (!Array.isArray(value)) return [];
  const allowed = new Set([
    'id',
    'name',
    'kind',
    'localPort',
    'remoteHost',
    'remotePort',
    'autoStart',
  ]);
  const seen = new Set<string>();
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const rule = item as Record<string, unknown>;
    if (!Object.keys(rule).every((key) => allowed.has(key))) return [];
    const id = cleanOptionalText(rule.id);
    const name = cleanOptionalText(rule.name);
    const remoteHost = cleanOptionalText(rule.remoteHost) ?? '';
    const localPort = Number(rule.localPort);
    const remotePort = Number(rule.remotePort);
    if (
      !id
      || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)
      || seen.has(id)
      || !name
      || name.length > 100
      || /[\u0000-\u001f\u007f]/.test(name)
      || (rule.kind !== 'local' && rule.kind !== 'remote' && rule.kind !== 'dynamic')
      || !Number.isInteger(localPort)
      || localPort < 1
      || localPort > 65_535
      || (rule.kind !== 'dynamic' && (!remoteHost || !Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65_535))
      || (rule.kind === 'remote' && !['127.0.0.1', 'localhost', '::1'].includes(remoteHost))
    ) return [];
    seen.add(id);
    return [{
      id,
      name,
      kind: rule.kind,
      localPort,
      remoteHost: rule.kind === 'dynamic' ? '' : remoteHost,
      remotePort: rule.kind === 'dynamic' ? 0 : remotePort,
      autoStart: rule.autoStart === true,
    }];
  });
}

export interface ConnectionExportFile {
  schemaVersion: 3;
  exportedAt: string;
  profiles: ExportedProfile[];
}

export function exportConnections(
  profiles: ConnectionProfile[],
  exportedAt = new Date().toISOString(),
): string {
  const payload: ConnectionExportFile = {
    schemaVersion: 3,
    exportedAt,
    profiles: profiles.map((profile) => ({
      name: profile.name,
      host: profile.host,
      port: profile.port,
      username: profile.username,
      authMethod: profile.authMethod,
      jumpHost: profile.jumpHost
        ? {
            host: profile.jumpHost.host,
            port: profile.jumpHost.port,
            username: profile.jumpHost.username,
            authMethod: profile.jumpHost.authMethod,
          }
        : undefined,
      group: profile.group ? redactTerminalSecrets(profile.group) : undefined,
      tags: (profile.tags ?? []).map((tag) => redactTerminalSecrets(tag)),
      favorite: Boolean(profile.favorite),
      notes: profile.notes ? redactTerminalSecrets(profile.notes) : undefined,
      portForwards: sanitizePortForwardRules(profile.portForwards),
    })),
  };
  return JSON.stringify(payload, null, 2);
}

export function parseConnectionExport(content: string): ConnectionImportCandidate[] {
  try {
    const parsed = JSON.parse(content) as Partial<ConnectionExportFile>;
    if (
      parsed.schemaVersion !== 3
      || !Array.isArray(parsed.profiles)
    ) return [];
    return parsed.profiles.flatMap((profile, index) => {
      if (!profile || typeof profile !== 'object') return [];
      const candidate = profile as Partial<ExportedProfile>;
      if (
        typeof candidate.name !== 'string'
        || typeof candidate.host !== 'string'
        || typeof candidate.username !== 'string'
        || !candidate.name.trim()
        || !candidate.host.trim()
        || !candidate.username.trim()
        || !isAuthMethod(candidate.authMethod)
      ) return [];
      return [{
        id: `shellspan:${index}:${candidate.name}`,
        source: 'shellspan' as const,
        name: candidate.name,
        host: candidate.host,
        port: parsePort(String(candidate.port ?? 22)),
        username: candidate.username,
        // Key material and device-local references are deliberately absent;
        // imported key profiles must be rebound by the user.
        authMethod: candidate.authMethod,
        jumpHost: sanitizeExportedJumpHost(candidate.jumpHost),
        group: cleanOptionalText(candidate.group),
        tags: cleanTags(candidate.tags),
        favorite: candidate.favorite === true,
        notes: cleanOptionalText(candidate.notes),
        portForwards: sanitizePortForwardRules(candidate.portForwards),
        warnings: candidate.authMethod === 'key' ? ['key-rebind-required'] : [],
      }];
    });
  } catch {
    return [];
  }
}

export function parseConnectionImport(content: string): ConnectionImportCandidate[] {
  const trimmed = content.trimStart();
  return trimmed.startsWith('{')
    ? parseConnectionExport(content)
    : parseOpenSshConfig(content);
}

export function buildConnectionImportPreview(
  candidates: ConnectionImportCandidate[],
  existing: ConnectionProfile[],
): ConnectionImportPreview[] {
  return candidates.map((candidate) => ({
    ...candidate,
    conflict: existing.some((profile) => (
      profile.name.toLocaleLowerCase() === candidate.name.toLocaleLowerCase()
      || (
        profile.host.toLocaleLowerCase() === candidate.host.toLocaleLowerCase()
        && profile.port === candidate.port
        && profile.username.toLocaleLowerCase() === candidate.username.toLocaleLowerCase()
      )
    )),
  }));
}

/**
 * Imports a selected batch as one logical transaction. The backing stores use
 * separate OS/database APIs, so a failure is compensated by deleting every
 * profile and key created by this batch in reverse order.
 */
export async function importConnectionsTransactionally(
  candidates: ConnectionImportCandidate[],
  dependencies: ConnectionImportDependencies,
): Promise<ConnectionImportResult> {
  const profileIds: string[] = [];
  const keyIds: string[] = [];
  const keyByPath = new Map<string, string>();
  try {
    for (const candidate of candidates) {
      let keychainKeyId: string | undefined;
      if (candidate.identityFile) {
        keychainKeyId = keyByPath.get(candidate.identityFile);
        if (!keychainKeyId) {
          const privateKey = await dependencies.readTextFile(candidate.identityFile);
          const key = await dependencies.addKey({
            label: candidate.identityFile.split(/[\\/]/).pop() ?? candidate.name,
            kind: 'keyFile',
            privateKey,
          });
          keychainKeyId = key.id;
          keyByPath.set(candidate.identityFile, key.id);
          keyIds.push(key.id);
        }
      }
      const profile = await dependencies.addProfile({
        name: candidate.name,
        host: candidate.host,
        port: candidate.port,
        username: candidate.username,
        authMethod: candidate.authMethod,
        keychainKeyId,
        jumpHost: candidate.jumpHost,
        ...(candidate.transportMode ? { transportMode: candidate.transportMode } : {}),
        ...(candidate.opensshAlias ? { opensshAlias: candidate.opensshAlias } : {}),
        group: candidate.group,
        tags: candidate.tags,
        favorite: candidate.favorite,
        notes: candidate.notes,
        portForwards: candidate.portForwards,
      });
      profileIds.push(profile.id);
    }
    return { profileIds, keyIds };
  } catch (error) {
    for (const profileId of [...profileIds].reverse()) {
      try {
        await dependencies.removeProfile(profileId);
      } catch (rollbackError) {
        dependencies.onRollbackError?.('profile', profileId, rollbackError);
      }
    }
    for (const keyId of [...keyIds].reverse()) {
      try {
        await dependencies.removeKey(keyId);
      } catch (rollbackError) {
        dependencies.onRollbackError?.('key', keyId, rollbackError);
      }
    }
    throw error;
  }
}

function sameJumpHostEndpoint(
  left: ConnectionProfile['jumpHost'],
  right: ConnectionImportCandidate['jumpHost'],
): boolean {
  if (!left && !right) return true;
  if (!left || !right) return false;
  return (
    left.host === right.host
    && left.port === right.port
    && left.username === right.username
  );
}

function normalizeIdentityFiles(files: readonly string[] | undefined): string[] {
  if (!files || files.length === 0) return [];
  return [...new Set(files.map((item) => item.trim()).filter(Boolean))];
}

function sameSyncSource(
  left: ProfileSyncSource | undefined,
  right: ProfileSyncSource,
): boolean {
  if (!left || left.kind !== right.kind || left.alias !== right.alias) return false;
  const leftFiles = normalizeIdentityFiles(left.identityFiles);
  const rightFiles = normalizeIdentityFiles(right.identityFiles);
  if (leftFiles.length !== rightFiles.length) return false;
  return leftFiles.every((value, index) => value === rightFiles[index]);
}

function isSyncedOpenSshProfile(profile: ConnectionProfile): boolean {
  return profile.syncSource?.kind === 'sshConfig';
}

/**
 * Syncs OpenSSH config hosts into ShellSpan profiles:
 * - Adds new hosts using `authMethod: 'auto'` with structured `syncSource` metadata
 *   and default group `SSH Config`, without duplicating local private keys into Keychain.
 * - Matches existing synced hosts via `syncSource.alias`,
 *   so users can freely rename or regroup synced connections without losing sync tracking.
 * - Preserves manually created profiles outside OpenSSH sync on name/endpoint conflicts
 *   and never deletes local profiles when hosts are removed from `~/.ssh/config`.
 */
export async function syncOpenSshConfigProfiles(
  hosts: OpenSshConfigHost[],
  dependencies: OpenSshSyncDependencies,
): Promise<OpenSshSyncResult> {
  const addedIds: string[] = [];
  const updatedIds: string[] = [];
  const unchangedIds: string[] = [];
  const skippedNames: string[] = [];

  const updatedSnapshots: Array<{
    id: string;
    snapshot: Partial<Omit<ConnectionProfile, 'id' | 'createdAt' | 'updatedAt'>>;
  }> = [];
  const handledAliases = new Set<string>();

  try {
    for (const candidate of hosts) {
      const normalizedAlias = candidate.alias.toLocaleLowerCase();
      if (handledAliases.has(normalizedAlias)) continue;
      handledAliases.add(normalizedAlias);

      const identityFiles = normalizeIdentityFiles(candidate.identityFiles);
      const nextSyncSource: ProfileSyncSource = {
        kind: 'sshConfig',
        alias: candidate.alias,
        ...(identityFiles.length > 0 ? { identityFiles } : {}),
      };

      const existingSynced = dependencies.existingProfiles.find(
        (profile) =>
          profile.syncSource?.kind === 'sshConfig'
          && profile.syncSource.alias.toLocaleLowerCase() === normalizedAlias,
      );

      if (!existingSynced) {
        const manualConflict = dependencies.existingProfiles.some(
          (profile) =>
            !isSyncedOpenSshProfile(profile)
            && (
              profile.name.toLocaleLowerCase() === normalizedAlias
              || (
                profile.host.toLocaleLowerCase() === candidate.host.toLocaleLowerCase()
                && profile.port === candidate.port
                && profile.username.toLocaleLowerCase() === candidate.username.toLocaleLowerCase()
              )
            ),
        );
        if (manualConflict) {
          skippedNames.push(candidate.alias);
          continue;
        }
      }

      if (existingSynced) {
        const updates: Partial<Omit<ConnectionProfile, 'id' | 'createdAt' | 'updatedAt'>> = {};
        const snapshot: Partial<Omit<ConnectionProfile, 'id' | 'createdAt' | 'updatedAt'>> = {};

        if (existingSynced.host !== candidate.host) {
          updates.host = candidate.host;
          snapshot.host = existingSynced.host;
        }
        if (existingSynced.port !== candidate.port) {
          updates.port = candidate.port;
          snapshot.port = existingSynced.port;
        }
        if (existingSynced.username !== candidate.username) {
          updates.username = candidate.username;
          snapshot.username = existingSynced.username;
        }
        if (!sameSyncSource(existingSynced.syncSource, nextSyncSource)) {
          updates.syncSource = nextSyncSource;
          snapshot.syncSource = existingSynced.syncSource;
        }
        if (candidate.jumpHost && !sameJumpHostEndpoint(existingSynced.jumpHost, candidate.jumpHost)) {
          updates.jumpHost = candidate.jumpHost;
          snapshot.jumpHost = existingSynced.jumpHost;
        }

        if (Object.keys(updates).length === 0) {
          unchangedIds.push(existingSynced.id);
        } else {
          await dependencies.updateProfile(existingSynced.id, updates);
          updatedSnapshots.push({ id: existingSynced.id, snapshot });
          updatedIds.push(existingSynced.id);
        }
      } else {
        const created = await dependencies.addProfile({
          name: candidate.alias,
          host: candidate.host,
          port: candidate.port,
          username: candidate.username,
          authMethod: 'auto',
          jumpHost: candidate.jumpHost,
          ...(candidate.recommendedTransport === 'systemOpenSsh'
            ? { transportMode: 'systemOpenSsh' as const, opensshAlias: candidate.alias }
            : {}),
          group: OPENSSH_SYNC_GROUP,
          syncSource: nextSyncSource,
        });
        addedIds.push(created.id);
      }
    }

    const removedAliases = dependencies.existingProfiles
      .filter(
        (profile) =>
          profile.syncSource?.kind === 'sshConfig'
          && !handledAliases.has(profile.syncSource.alias.toLocaleLowerCase()),
      )
      .map((profile) => profile.syncSource!.alias);

    return {
      addedIds,
      updatedIds,
      unchangedIds,
      skippedNames,
      removedAliases,
    };
  } catch (error) {
    for (const { id, snapshot } of [...updatedSnapshots].reverse()) {
      try {
        await dependencies.updateProfile(id, snapshot);
      } catch (rollbackError) {
        dependencies.onRollbackError?.('profile', id, rollbackError);
      }
    }
    for (const profileId of [...addedIds].reverse()) {
      try {
        await dependencies.removeProfile(profileId);
      } catch (rollbackError) {
        dependencies.onRollbackError?.('profile', profileId, rollbackError);
      }
    }
    throw error;
  }
}
