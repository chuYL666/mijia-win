export const project = 'chuYL666/mijia-win';
export const repository = `https://github.com/${project}`;
export const releasesPage = `${repository}/releases`;
export const latestReleasePage = `${releasesPage}/latest`;
export const latestReleaseEndpoint = `https://api.github.com/repos/${project}/releases/latest`;

export type WindowsRelease = {
  tag: string;
  portable: string | null;
};

/** 正式版发布 `mijia-desktop-vX.Y.Z-windows-x64-portable.zip`（旧版本用过
 *  `mijia-desktop-X.Y.Z-portable.zip`）；两种命名都认，优先新命名。 */
export function windowsRelease(release: unknown): WindowsRelease | null {
  if (!release || typeof release !== 'object') return null;
  const { tag_name, draft, prerelease, assets } = release as Record<string, unknown>;
  if (draft !== false || prerelease !== false || typeof tag_name !== 'string'
      || !/^v\d+\.\d+\.\d+$/.test(tag_name) || !Array.isArray(assets)) return null;
  const version = tag_name.slice(1);
  const names = [`mijia-desktop-v${version}-windows-x64-portable.zip`, `mijia-desktop-${version}-portable.zip`];
  const portable = names.map(name => {
    const url = `${releasesPage}/download/${tag_name}/${name}`;
    return assets.some(asset => asset?.name === name && asset?.state === 'uploaded'
      && asset?.browser_download_url === url) ? url : null;
  }).find((url): url is string => !!url) ?? null;
  return { tag: tag_name, portable };
}
