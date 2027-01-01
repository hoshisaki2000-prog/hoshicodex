// Only for secondary surfaces (notifications, activity and opt-in snippets).
// The original message stays available in the user's own conversation.
export function dotPreview(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/-----BEGIN [^\n-]*PRIVATE KEY-----[\s\S]*/gi,'[已隐藏]')
    .replace(/\b(?:sk[-_]|gh[pousr]_|github_pat_)[a-zA-Z0-9._-]{4,}/gi,'[已隐藏]')
    .replace(/\bBearer\s+[^\s,，。；;]+/gi,'Bearer [已隐藏]')
    .replace(/(密码|口令|密钥|令牌|验证码|password|passwd|secret|token|api[_ -]?key)["']?(?:\s*(?:是|为|[:：=])\s*|\s+)(?:"[^"\n]*"|'[^'\n]*'|[^\s，。；;]+)/gi,'$1 [已隐藏]')
    .replace(/(?:\/(?:Users|home|root|tmp|private|opt|var|etc|usr|run|srv|mnt|data)\/|[A-Za-z]:\\|~\/)[^\s，。；;）)]+/g,'[本地路径]')
    .trim();
}
