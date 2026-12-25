import { describe, expect, it } from 'vitest';
import {
  formatDisplayLocalPath,
  isPosixRootPath,
  isPortableRootPath,
  normalizePortablePath,
  parentPosixPath,
  parentPortablePath,
  parsePosixPath,
  parsePortablePath,
  portableBaseName,
  posixBaseName,
  stripWindowsVerbatimPath,
} from '../path-utils';

describe('portable path utilities', () => {
  it('normalizes Windows drive and verbatim paths to slash-separated paths', () => {
    expect(normalizePortablePath('C:\\Users\\tester')).toBe('C:/Users/tester');
    expect(normalizePortablePath('\\\\?\\C:\\Users\\tester')).toBe('C:/Users/tester');
  });

  it('normalizes Windows UNC paths without losing the network root', () => {
    expect(normalizePortablePath('\\\\?\\UNC\\server\\share\\folder')).toBe(
      '//server/share/folder',
    );
  });

  it('builds navigable segments for drive, UNC, and POSIX paths', () => {
    expect(parsePortablePath('C:/Users/tester')).toMatchObject({
      rootPath: 'C:/',
      segments: [
        { name: 'Users', path: 'C:/Users' },
        { name: 'tester', path: 'C:/Users/tester' },
      ],
    });
    expect(parsePortablePath('//server/share/folder').rootPath).toBe('//server/share/');
    expect(parsePortablePath('/Users/tester').segments[1]?.path).toBe('/Users/tester');
  });

  it('keeps parent navigation inside each platform root', () => {
    expect(parentPortablePath('C:/Users/tester')).toBe('C:/Users');
    expect(parentPortablePath('C:/Users')).toBe('C:/');
    expect(parentPortablePath('//server/share/folder')).toBe('//server/share/');
    expect(parentPortablePath('/Users')).toBe('/');
    expect(isPortableRootPath('C:/')).toBe(true);
    expect(isPortableRootPath('//server/share/')).toBe(true);
  });

  it('preserves remote POSIX backslashes in segment names and targets', () => {
    expect(parsePosixPath('/home/name\\with\\slashes/child')).toMatchObject({
      rootPath: '/',
      segments: [
        { name: 'home', path: '/home' },
        { name: 'name\\with\\slashes', path: '/home/name\\with\\slashes' },
        {
          name: 'child',
          path: '/home/name\\with\\slashes/child',
        },
      ],
    });
    expect(parentPosixPath('/home/name\\with\\slashes/child')).toBe(
      '/home/name\\with\\slashes',
    );
  });

  it('does not reinterpret a leading double slash as a remote UNC root', () => {
    expect(parsePosixPath('//server/share')).toMatchObject({
      rootLabel: '/',
      rootPath: '/',
      segments: [
        { name: 'server', path: '//server' },
        { name: 'share', path: '//server/share' },
      ],
    });
    expect(parentPosixPath('//server/share')).toBe('//server');
    expect(isPosixRootPath('//server/share/')).toBe(false);
  });

  it('formats Windows local paths without corrupting POSIX filenames containing backslashes', () => {
    expect(formatDisplayLocalPath('\\\\?\\C:\\Users\\zhengbiwen\\cool-page\\index.html')).toBe(
      'C:/Users/zhengbiwen/cool-page/index.html',
    );
    expect(formatDisplayLocalPath('\\\\?\\UNC\\server\\share\\file.txt')).toBe(
      '//server/share/file.txt',
    );
    expect(formatDisplayLocalPath('C:\\Users\\zhengbiwen\\file.txt')).toBe(
      'C:/Users/zhengbiwen/file.txt',
    );
    expect(formatDisplayLocalPath('/Users/dev/project/foo\\bar.txt')).toBe(
      '/Users/dev/project/foo\\bar.txt',
    );
    expect(stripWindowsVerbatimPath('//?/C:/Users/zhengbiwen/index.html')).toBe(
      'C:/Users/zhengbiwen/index.html',
    );
    expect(stripWindowsVerbatimPath('/srv/app/weird\\name.txt')).toBe(
      '/srv/app/weird\\name.txt',
    );
  });

  it('preserves literal backslashes in POSIX local paths and extracts base names safely', () => {
    expect(parsePortablePath('/Users/alice/a\\b')).toMatchObject({
      rootPath: '/',
      segments: [
        { name: 'Users', path: '/Users' },
        { name: 'alice', path: '/Users/alice' },
        { name: 'a\\b', path: '/Users/alice/a\\b' },
      ],
    });
    expect(parentPortablePath('/Users/alice/a\\b')).toBe('/Users/alice');
    expect(posixBaseName('/data/foo\\bar.txt')).toBe('foo\\bar.txt');
    expect(posixBaseName('/data/dir/')).toBe('dir');
    expect(portableBaseName('/Users/alice/foo\\bar.txt')).toBe('foo\\bar.txt');
    expect(portableBaseName('C:\\Users\\alice\\bar.txt')).toBe('bar.txt');
  });
});
