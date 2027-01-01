import { randomBytes, scryptSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

process.umask(0o077);
const directory = process.argv[2];
if (!directory) throw new Error('请指定凭据目录。');
mkdirSync(directory, { recursive: true, mode: 0o700 });
const passwordFile = join(directory, 'password-hash');
const masterFile = join(directory, 'provider-master');

if (existsSync(masterFile)) {
  if (readFileSync(masterFile).length !== 32) throw new Error('加密主密钥长度有误，请检查备份。');
} else {
  if (existsSync(passwordFile)) throw new Error('凭据不完整，请从备份恢复 provider-master。');
  writeFileSync(masterFile, randomBytes(32), { flag: 'wx' });
}
if (!existsSync(passwordFile)) {
  const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
  if (password !== password.trim() || password.length < 12 || password.length > 128 ||
      /[\r\n\0]/.test(password)) {
    throw new Error('登录密码须为 12 至 128 位，首尾不能有空格。');
  }
  const salt = randomBytes(24);
  const hash = scryptSync(password, salt, 32);
  writeFileSync(passwordFile, salt.toString('hex') + ':' + hash.toString('hex'), { flag: 'wx' });
} else if (!/^[a-f0-9]{48}:[a-f0-9]{64}$/.test(readFileSync(passwordFile, 'utf8').trim())) {
  throw new Error('登录密码文件格式有误，请检查备份。');
}
