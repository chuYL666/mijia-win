export const project = 'chuYL666/mijia-win';
export const repository = `https://github.com/${project}`;
export const releasesPage = `${repository}/releases`;
export const latestReleasePage = `${releasesPage}/latest`;
export const latestReleaseEndpoint = `https://api.github.com/repos/${project}/releases/latest`;

export type WindowsRelease = {
  tag: string;
  portable: string | null;
};

/** 本仓库每个正式版只发布一个便携包：vX.Y.Z 标签下的 mijia-desktop-X.Y.Z-portable.zip。 */
export function windowsRelease(release: unknown): WindowsRelease | null {
  if (!release || typeof release !== 'object') return null;
  const { tag_name, draft, prerelease, assets } = release as Record<string, unknown>;
  if (draft !== false || prerelease !== false || typeof tag_name !== 'string'
      || !/^v\d+\.\d+\.\d+$/.test(tag_name) || !Array.isArray(assets)) return null;
  const version = tag_name.slice(1);
  const name = `mijia-desktop-${version}-portable.zip`;
  const url = `${releasesPage}/download/${tag_name}/${name}`;
  const portable = assets.some(asset => asset?.name === name && asset?.state === 'uploaded'
    && asset?.browser_download_url === url) ? url : null;
  return { tag: tag_name, portable };
}
