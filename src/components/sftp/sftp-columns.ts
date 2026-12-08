export interface SftpColumnLayout {
  gridTemplateColumns: string;
  showKind: boolean;
  showOwnerGroup: boolean;
  rowHeight: number;
}

export function resolveSftpColumnLayout(
  side: 'local' | 'remote',
  listWidth?: number,
): SftpColumnLayout {
  const measured = listWidth !== undefined && listWidth > 0;
  const isNarrow = measured && listWidth < 680;
  const showKind = true;
  const showOwnerGroup = side === 'remote' && !isNarrow;

  const tracks = ['minmax(300px, 1fr)', '148px', '88px', '96px'];
  if (showOwnerGroup) {
    tracks.push('88px', '88px');
  }

  return {
    gridTemplateColumns: tracks.join(' '),
    showKind,
    showOwnerGroup,
    rowHeight: side === 'remote' ? 40 : 36,
  };
}
