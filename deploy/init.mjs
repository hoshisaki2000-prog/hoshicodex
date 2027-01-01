import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

process.umask(0o077);
const directory = process.argv[2];
if (!directory) throw new Error('请指定凭据目录。');
mkdirSync(directory, { recursive: true, mode: 0o700 });
const passwordFile = join(directory, 'password-hash');
const masterFile = join(directory, 'provider-master');
const setupFile = join(directory, 'setup-token');
if (existsSync(passwordFile) && !/^[a-f0-9]{48}:[a-f0-9]{64}$/.test(readFileSync(passwordFile, 'utf8').trim())) {
  throw new Error('旧版登录密码文件格式有误，请检查备份。');
}
if (existsSync(masterFile)) {
  if (readFileSync(masterFile).length !== 32) throw new Error('加密主密钥长度有误，请检查备份。');
} else {
  if (existsSync(passwordFile)) throw new Error('凭据不完整，请从备份恢复 provider-master。');
  writeFileSync(masterFile, randomBytes(32), { flag: 'wx', mode: 0o600 });
}
if (!existsSync(setupFile)) writeFileSync(setupFile, randomBytes(24).toString('hex'), { flag: 'wx', mode: 0o600 });
if (!/^[a-f0-9]{48}$/.test(readFileSync(setupFile, 'utf8').trim())) throw new Error('首次安装凭据格式有误。');
