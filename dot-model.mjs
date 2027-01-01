import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { runTurn } from './codex-bridge.mjs';

// Use the panel's official CLI and the same isolated, text-only path as a
// connection check. Dot never needs an execution tool.
export async function streamDot({provider,instructions,messages,signal,onText,home = process.env.HOME}) {
  const checks = join(home,'checks');
  mkdirSync(checks,{recursive:true,mode:0o700});
  const temp = mkdtempSync(join(checks,'dot-'));
  let answer = '';
  try {
    const cwd = join(temp,'project');
    mkdirSync(cwd,{mode:0o700});
    const prompt = '以下是你和用户的对话记录，按顺序排列。请直接回复最后一条用户消息。\n' +
      JSON.stringify(messages);
    await runTurn({
      provider:{ model:provider.model, openRelay:provider.openTextRelay, openTextRelay:provider.openTextRelay },
      cwd, home:temp, codexHome:temp, ephemeral:true, readOnly:true, prompt,
      instructions, effort:'low', signal:AbortSignal.any([signal,AbortSignal.timeout(90000)]),
      onEvent(event) {
        if (event.type !== 'delta') return;
        answer = event.replace ? event.text : answer + event.text;
        onText(answer);
      },
    });
    if (!answer.trim()) throw new Error('暂时没有收到 Dot 的回复。');
    return answer.trim();
  } finally { rmSync(temp,{recursive:true,force:true}); }
}
