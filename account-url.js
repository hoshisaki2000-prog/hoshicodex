// Bind resources to the account that displayed them. Another tab may replace
// the shared login cookie before a preview, image or download is requested.
export function accountURL(path, account) {
  if (!account || !path.startsWith('/api/')) return path;
  const url = new URL(path, 'https://hoshicodex.invalid');
  url.searchParams.set('account', account);
  return url.pathname + url.search + url.hash;
}
