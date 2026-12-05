const GENERIC_READ_ONLY_COMMANDS = new Set([
  'df', 'du', 'id', 'ls', 'ps', 'stat', 'uname', 'uptime', 'whoami',
]);
const SAFE_HOSTNAME_ARGUMENTS = new Set([
  '-A', '-d', '-f', '-i', '-I', '-s', '--all-fqdns', '--all-ip-addresses', '--domain',
  '--fqdn', '--help', '--ip-address', '--short', '--version',
]);
const MUTATING_JOURNALCTL_OPTIONS = [
  '--flush', '--relinquish-var', '--rotate', '--setup-keys', '--smart-relinquish-var',
  '--sync', '--update-catalog', '--vacuum-',
];
const UNSAFE_KUBECTL_OPTION_PREFIXES = [
  '--kubeconfig', '--profile', '--profile-output', '--log-file', '--log-dir',
  '--cache-dir', '--token', '--client-key', '--client-certificate',
  '--certificate-authority', '--server', '--as', '--as-group', '--as-uid',
  '--password', '--username', '--tls-server-name', '--insecure-skip-tls-verify',
];

function normalizePosixPath(value: string): string {
  const stack: string[] = [];
  for (const segment of value.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') stack.pop();
    else stack.push(segment);
  }
  return value.startsWith('/') ? `/${stack.join('/')}` : stack.join('/');
}

function isBlockingDevicePath(argument: string): boolean {
  if (argument === '-') return true;
  if (!argument.startsWith('/')) return false;
  const normalized = normalizePosixPath(argument);
  return /^\/(?:dev\/(?:full|null|random|urandom|zero|tty|stdin|fd\/0)|proc\/(?:self|\d+)\/fd\/0)$/.test(
    normalized,
  );
}

function hasFollowOrWatchOption(args: string[]): boolean {
  return args.some((argument) => (
    argument === '-F'
    || /^-[^-]*[fw][^-]*$/i.test(argument)
    || argument === '--watch-only'
    || argument.startsWith('--follow')
    || argument.startsWith('--watch')
  ));
}

function hasEnabledFlag(args: string[], option: string): boolean {
  let state: boolean | undefined;
  for (const argument of args) {
    if (argument === option || argument === `${option}=true`) {
      state = true;
    } else if (argument.startsWith(`${option}=`)) {
      state = false;
    }
  }
  return state === true;
}

function hasValidatedNumericLimit(
  args: string[],
  longOption: string,
  shortOption: string | undefined,
  pattern: RegExp,
): boolean {
  let seen = false;
  const longPrefix = `${longOption}=`;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument.startsWith(longPrefix)) {
      seen = true;
      if (!pattern.test(argument.slice(longPrefix.length))) return false;
      continue;
    }
    if (argument === longOption) {
      seen = true;
      if (!pattern.test(args[index + 1] ?? '')) return false;
      index += 1;
      continue;
    }
    if (!shortOption) continue;
    if (argument === shortOption) {
      seen = true;
      if (!pattern.test(args[index + 1] ?? '')) return false;
      index += 1;
      continue;
    }
    if (argument.startsWith(shortOption) && argument.length > shortOption.length) {
      seen = true;
      if (!pattern.test(argument.slice(shortOption.length))) return false;
    }
  }
  return seen;
}

function hasNumericLimit(args: string[], longOption: string, shortOption?: string): boolean {
  return hasValidatedNumericLimit(args, longOption, shortOption, /^\d+$/);
}

function hasPositiveNumericLimit(args: string[], longOption: string, shortOption: string): boolean {
  return hasValidatedNumericLimit(args, longOption, shortOption, /^[1-9]\d*$/);
}

function hasUnsafeKubectlOption(args: string[]): boolean {
  return args.some((argument) => (
    argument === '-s'
    || UNSAFE_KUBECTL_OPTION_PREFIXES.some(
      (prefix) => argument === prefix || argument.startsWith(`${prefix}=`),
    )
  ));
}

const TAIL_HEAD_VALUE_OPTIONS = new Set(['-n', '-c', '--lines', '--bytes']);
const GREP_VALUE_OPTIONS = new Set([
  '-e', '-f', '-m', '-A', '-B', '-C', '--regexp', '--file', '--max-count',
  '--after-context', '--before-context', '--context', '--color', '--exclude', '--include',
]);

function hasNonOptionFileOperand(
  args: string[],
  minOperands = 1,
  valueOptions?: ReadonlySet<string>,
): boolean {
  let operands = 0;
  let afterDoubleDash = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (!afterDoubleDash && argument === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (argument === '-') return false;
    if (!afterDoubleDash && argument.startsWith('-')) {
      if (valueOptions?.has(argument)) {
        const optionValue = args[index + 1];
        if (!optionValue || isBlockingDevicePath(optionValue)) return false;
        index += 1;
      }
      continue;
    }
    if (isBlockingDevicePath(argument)) return false;
    operands += 1;
  }
  return operands >= minOperands;
}

/**
 * Validates commands before the AI panel offers its paste-only shortcut.
 * The allowlist intentionally excludes shell syntax and state-changing forms.
 */
export function isSafeReadOnlyCommand(command: string): boolean {
  const normalized = command.trim();
  if (
    !normalized
    || /[\u0000-\u001f\u007f-\u009f]/u.test(normalized)
    || !/^[\p{L}\p{N} ._\/%:=+,@-]+$/u.test(normalized)
  ) return false;
  const [program, ...args] = normalized.split(/ +/);
  const action = args[0];
  if (program === 'tail') {
    return !hasFollowOrWatchOption(args) && hasNonOptionFileOperand(args, 1, TAIL_HEAD_VALUE_OPTIONS);
  }
  if (program === 'head') {
    return hasNonOptionFileOperand(args, 1, TAIL_HEAD_VALUE_OPTIONS);
  }
  if (program === 'cat') {
    return hasNonOptionFileOperand(args, 1);
  }
  if (program === 'grep') {
    return hasNonOptionFileOperand(args, 2, GREP_VALUE_OPTIONS);
  }
  if (program === 'free') {
    const repeats = args.some((argument) => (
      argument === '-s'
      || argument === '--seconds'
      || /^-[^-]*s/.test(argument)
      || argument.startsWith('--seconds=')
    ));
    return !repeats || hasPositiveNumericLimit(args, '--count', '-c');
  }
  if (program === 'lsof') {
    return !args.some((argument) => /^[+-][^-]*r/i.test(argument));
  }
  if (program === 'netstat') {
    return !args.some((argument) => (
      argument === '--continuous'
      || /^-[^-]*[cw][^-]*$/.test(argument)
    ));
  }
  if (GENERIC_READ_ONLY_COMMANDS.has(program)) return true;
  if (program === 'date') {
    return args.every((argument) => (
      argument === '-u'
      || argument === '--utc'
      || argument === '--help'
      || argument === '--version'
      || argument.startsWith('+')
      || argument.startsWith('--iso-8601')
      || argument.startsWith('--rfc-3339')
    ));
  }
  if (program === 'hostname') return args.every((argument) => SAFE_HOSTNAME_ARGUMENTS.has(argument));
  if (program === 'journalctl') {
    return !hasFollowOrWatchOption(args) && !args.some((argument) => (
      MUTATING_JOURNALCTL_OPTIONS.some((option) => argument.startsWith(option))
    )) && hasNumericLimit(args, '--lines', '-n');
  }
  if (program === 'ss') {
    return !args.some((argument) => (
      argument === '--kill'
      || argument === '--events'
      || argument === '--diag'
      || argument.startsWith('--diag=')
      || /^-[^-]*[DEK]/.test(argument)
    ));
  }
  if (program === 'systemctl') return ['status', 'show', 'is-active', 'list-units'].includes(action);
  if (program === 'docker') {
    if (action === 'stats') return hasEnabledFlag(args.slice(1), '--no-stream');
    if (action === 'logs') {
      return !hasFollowOrWatchOption(args.slice(1))
        && hasNumericLimit(args.slice(1), '--tail');
    }
    return ['ps', 'inspect'].includes(action);
  }
  if (program === 'kubectl') {
    const rest = args.slice(1);
    if (hasUnsafeKubectlOption(rest)) return false;
    if (action === 'logs') {
      return !hasFollowOrWatchOption(rest) && hasNumericLimit(rest, '--tail');
    }
    if (action === 'get') return !hasFollowOrWatchOption(rest);
    return ['describe', 'top'].includes(action);
  }
  return false;
}
