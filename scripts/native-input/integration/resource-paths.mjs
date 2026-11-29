import { isAbsolute, relative, resolve, sep } from 'node:path';

export const nativeInputBuildPath = 'src-tauri/target/native-input';
export const nativeInputGeneratedPath = `${nativeInputBuildPath}/generated`;
export const nativeInputSourcesPath = `${nativeInputBuildPath}/sources`;
export const nativeInputSourcesArchiveName = 'ShellSpan-native-input-sources.tar.gz';

export const NATIVE_INPUT_NOTICE_README = [
  'GNU Bash/Readline and the ShellSpan Bash adapter are licensed under GPL-3.0-or-later.',
  'License notices are in notices/ (bash-COPYING, bash-AUTHORS, and ncurses-COPYRIGHT when statically linked).',
  `Complete Corresponding Source (GNU archives, official GNU patches, ShellSpan patches/build scripts, adapter source, and vendored Rust crates) is published alongside each release as ${nativeInputSourcesArchiveName} at https://github.com/hi-fullmoon/ShellSpan/releases.`,
  'Readline native display ABI: 1; explicit matching targets only. Linux x86_64 SSH uses the verified Bash in the private directory of a new session.',
  'ShellSpan adapter source: src-tauri/native-input-adapter; rebuild: python3 scripts/native-input/integration/build.py',
  '',
].join('\n');

export function nativeInputBuildDirectory(root, buildRoot, section) {
  const base = resolve(root, buildRoot);
  const fromTests = relative(resolve(root, 'artifacts/tests'), base);
  if (fromTests !== '..' && !fromTests.startsWith(`..${sep}`) && !isAbsolute(fromTests)) {
    return resolve(base, 'native-input', section);
  }
  return resolve(base, section);
}

export function nativeInputReleaseDirectory(root) {
  return resolve(root, nativeInputGeneratedPath);
}

export function nativeInputSourcesDirectory(root) {
  return resolve(root, nativeInputSourcesPath);
}
