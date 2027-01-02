import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';

const chromePath = [process.env.CHROME_BIN, '/opt/google/chrome/chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .find(path => path && existsSync(path));

test('details keep existing activity nodes, parse only changed Markdown and defer collapsed work',
  { skip: !chromePath, timeout: 90_000 }, async t => {
    const bundle = await build({
      stdin: {
        contents: `import { createDetails } from './details.js';
          import { reconcileChildren } from './dom-reconcile.mjs';
          globalThis.createDetails = createDetails;
          globalThis.reconcileChildren = reconcileChildren;`,
        resolveDir: new URL('..', import.meta.url).pathname,
      },
      bundle: true, write: false, format: 'iife', platform: 'browser', minify: true,
    });
    const browser = spawn(chromePath, [
      '--headless', '--no-sandbox', '--disable-dev-shm-usage', '--disable-background-networking',
      '--no-first-run', '--remote-debugging-pipe', 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    t.after(() => browser.kill());
    let sequence = 0;
    let buffer = '';
    const pending = new Map();
    browser.stdio[4].on('data', chunk => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\0')) !== -1) {
        const packet = buffer.slice(0,end);
        buffer = buffer.slice(end + 1);
        if (!packet) continue;
        const response = JSON.parse(packet);
        const request = pending.get(response.id);
        if (!request) continue;
        pending.delete(response.id);
        if (response.error) request.reject(new Error(response.error.message));
        else request.resolve(response.result);
      }
    });
    const rejectPending = error => { for (const request of pending.values()) request.reject(error); };
    browser.on('error', rejectPending);
    browser.on('exit', () => rejectPending(new Error('Headless browser exited')));
    const call = (method, params = {}, sessionId) => new Promise((resolve,reject) => {
      const id = ++sequence;
      pending.set(id,{ resolve, reject });
      browser.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    });
    const target = await call('Target.createTarget',{ url: 'about:blank' });
    const { sessionId } = await call('Target.attachToTarget',{ targetId: target.targetId, flatten: true });
    const response = await call('Runtime.evaluate',{
      expression: bundle.outputFiles[0].text + '\n(' + scenarios.toString() + ')()',
      returnByValue: true,
    },sessionId);
    assert.equal(response.exceptionDetails,undefined,JSON.stringify(response.exceptionDetails));
    const result = response.result.value;
    t.diagnostic(`Ten tool updates: ${result.markdownCallsAcrossTenToolUpdates} Markdown calls; collapsed activity: ${result.collapsedMarkdownCalls}; changed paragraph: ${result.changedCommentaryCalls}.`);
    t.diagnostic(`Selected agent timestamp update: ${result.agentTimestampMarkdownCalls} Markdown calls, ${result.agentTimestampMutations} DOM mutations; focus retained: ${result.agentFocusRetained}; selection retained: ${result.agentSelectionRetained}.`);
    assert.equal(result.initialMarkdownCalls,101);
    assert.equal(result.markdownCallsAcrossTenToolUpdates,0);
    assert.equal(result.timelineRetained,true);
    assert.equal(result.focusRetained,true);
    assert.equal(result.disclosureRetained,true);
    assert.equal(result.selectionRetained,true);
    assert.equal(result.changedCommentaryCalls,1);
    assert.equal(result.unchangedSnapshotMutations,0);
    assert.equal(result.batchUnrelatedMutations,0);
    assert.equal(result.diffUnrelatedMutations,0);
    assert.equal(result.diffFocusRetained,true);
    assert.equal(result.diffScrollRetained,true);
    assert.equal(result.fileListFocusRetained,true);
    assert.equal(result.removedFileFocusFallback,true);
    assert.equal(result.agentTimestampMarkdownCalls,0);
    assert.equal(result.agentTimestampMutations,0);
    assert.equal(result.agentFocusRetained,true);
    assert.equal(result.agentSelectionRetained,true);
    assert.equal(result.agentDisclosureRetained,true);
    assert.equal(result.agentChangedResultCalls,1);
    assert.equal(result.agentChangedResultVisible,true);
    assert.equal(result.agentChangedStatusVisible,true);
    assert.equal(result.agentChangedIdentityVisible,true);
    assert.equal(result.agentListHiddenResultMutations,0);
    assert.equal(result.agentListTimestampVisible,true);
    assert.equal(result.agentListFocusRetained,true);
    assert.equal(result.collapsedMarkdownCalls,0);
    assert.equal(result.expandedMarkdownCalls,5);
    assert.equal(result.earlierMarkdownCalls,100);
    assert.equal(result.reopenMarkdownCalls,100);
    assert.equal(result.preferenceExpansionCalls,5);
    assert.equal(result.reconcileFocusRetained,true);
    assert.equal(result.reconcileSelectionRetained,true);
    await call('Browser.close');
  });

function scenarios() {
  document.body.innerHTML = '<main id="messages"></main><dialog id="dialog" open><div id="sheet" style="height:250px;overflow:auto"></div></dialog>';
  document.documentElement.classList.add('no-motion');
  const el = (tag,className = '',text) => {
    const node = document.createElement(tag);
    node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  let markdownCalls = 0;
  const sheet = document.querySelector('#sheet');
  const dialog = document.querySelector('#dialog');
  const details = createDetails({
    $: selector => document.querySelector(selector), el, icon: () => el('i'),
    button(name,label,click) { const node = el('button','',label); node.onclick = click; return node; },
    openSheet() { dialog.open = true; sheet.replaceChildren(); },
    markdown(text) {
      markdownCalls++;
      const node = el('div','text');
      const disclosure = el('details');
      disclosure.append(el('summary','','状态'),el('p','',text));
      node.append(disclosure);
      return node;
    },
  });
  const old = {
    id:'old', role:'assistant', status:'done', createdAt:1,
    details:{ activity:Array.from({ length:100 },(_,i) => ({ seq:i + 1,kind:'commentary',text:'旧说明 ' + i,at:i + 1 })),
      endedAt:1000, changes:[] },
  };
  let current = { id:'new',role:'assistant',status:'running',createdAt:1001,text:'已经开始回复',
    details:{ elapsedMs:1000, activity:[{ seq:1,kind:'commentary',text:'当前说明',at:1001 }], changes:[] } };
  details.open([old,current]);
  const result = { initialMarkdownCalls:markdownCalls };
  markdownCalls = 0;
  const timeline = document.querySelector('.turn-timeline');
  const summary = timeline.querySelector('summary');
  summary.parentNode.open = true;
  summary.focus();
  const selected = timeline.querySelector('p').firstChild;
  const selection = window.getSelection();
  selection.setBaseAndExtent(selected,0,selected,2);
  for (let n = 0; n < 10; n++) {
    current = structuredClone(current);
    current.details.activity.push({ seq:n + 2,kind:'command',text:'执行命令',at:n + 2000,status:'completed' });
    details.sync(current);
  }
  result.markdownCallsAcrossTenToolUpdates = markdownCalls;
  result.timelineRetained = timeline === document.querySelector('.turn-timeline');
  result.focusRetained = document.activeElement === summary;
  result.disclosureRetained = summary.isConnected && summary.parentNode.open;
  result.selectionRetained = selection.anchorNode === selected && selection.toString() === '当前';
  markdownCalls = 0;
  current = structuredClone(current);
  current.details.activity[0].text += '更新';
  details.sync(current);
  result.changedCommentaryCalls = markdownCalls;
  const unchanged = new MutationObserver(() => {});
  unchanged.observe(document.querySelector('.turn-view'),{ childList:true,subtree:true });
  current = structuredClone(current);
  current.details.elapsedMs += 1000;
  current.text = '流式正文';
  details.sync(current);
  result.unchangedSnapshotMutations = unchanged.takeRecords().length;
  unchanged.disconnect();

  details.open([current],'activity',1);
  const batch = new MutationObserver(() => {});
  batch.observe(document.querySelector('.turn-view'),{ childList:true,subtree:true });
  current = structuredClone(current);
  current.details.activity.push({ seq:50,kind:'command',text:'批次以外的活动',at:3000,status:'completed' });
  details.sync(current);
  result.batchUnrelatedMutations = batch.takeRecords().length;
  batch.disconnect();

  current.details.changes = [{ path:'a.js',kind:'update',added:1,removed:0,diff:'@@ -1 +1 @@\n-old\n+' + 'new'.repeat(100) }];
  details.open([current],'changes');
  sheet.querySelector('.turn-file').click();
  const copy = sheet.querySelector('.turn-diff-title button');
  copy.focus();
  const diff = sheet.querySelector('.turn-diff');
  diff.style.cssText = 'overflow:auto;width:100px';
  diff.querySelector('code').style.cssText = 'display:block;width:max-content';
  diff.scrollLeft = 30;
  const horizontal = diff.scrollLeft;
  const diffObserver = new MutationObserver(() => {});
  diffObserver.observe(document.querySelector('.turn-view'),{ childList:true,subtree:true });
  current = structuredClone(current);
  current.details.changes.push({ path:'b.js',kind:'add',added:1,removed:0,diff:'+new' });
  details.sync(current);
  result.diffUnrelatedMutations = diffObserver.takeRecords().length;
  result.diffFocusRetained = document.activeElement === copy;
  result.diffScrollRetained = diff === sheet.querySelector('.turn-diff') && horizontal > 0 && diff.scrollLeft === horizontal;
  diffObserver.disconnect();

  sheet.querySelector('.turn-back').click();
  sheet.querySelector('.turn-file').focus();
  current = structuredClone(current);
  current.details.changes[1].added++;
  details.sync(current);
  result.fileListFocusRetained = document.activeElement.dataset.turnItem === JSON.stringify({ messageId:current.id,path:'a.js' });
  current = structuredClone(current);
  current.details.changes.shift();
  details.sync(current);
  result.removedFileFocusFallback = document.activeElement === sheet.querySelector('#turn-tab-changes');

  let agentMessage = structuredClone(current);
  const now = Date.now();
  agentMessage.details.agents = [
    { id:'alpha',name:'Alpha',status:'completed',task:'检查界面',result:'已有结果',updatedAt:now - 300000 },
    { id:'beta',name:'Beta',status:'completed',task:'检查布局',result:'其他结果',updatedAt:now - 600000 },
  ];
  details.open([agentMessage],'agents');
  sheet.querySelector('.turn-agent').click();
  const agentAnswer = sheet.querySelector('.turn-view > .text');
  const agentSummary = agentAnswer.querySelector('summary');
  agentSummary.parentNode.open = true;
  agentSummary.focus();
  const selectedResult = agentAnswer.querySelector('p').firstChild;
  selection.setBaseAndExtent(selectedResult,0,selectedResult,2);
  markdownCalls = 0;
  const agentObserver = new MutationObserver(() => {});
  agentObserver.observe(document.querySelector('.turn-view'),{ childList:true,subtree:true });
  agentMessage = structuredClone(agentMessage);
  agentMessage.details.agents[0].updatedAt += 1000;
  details.sync(agentMessage);
  result.agentTimestampMarkdownCalls = markdownCalls;
  result.agentTimestampMutations = agentObserver.takeRecords().length;
  result.agentFocusRetained = document.activeElement === agentSummary;
  result.agentSelectionRetained = selection.anchorNode === selectedResult && selection.toString() === '已有';
  result.agentDisclosureRetained = agentAnswer === sheet.querySelector('.turn-view > .text') && agentSummary.parentNode.open;
  agentObserver.disconnect();
  markdownCalls = 0;
  agentMessage = structuredClone(agentMessage);
  agentMessage.details.agents[0].result = '更新结果';
  details.sync(agentMessage);
  result.agentChangedResultCalls = markdownCalls;
  result.agentChangedResultVisible = sheet.querySelector('.turn-view > .text p').textContent === '更新结果';
  agentMessage = structuredClone(agentMessage);
  agentMessage.details.agents[0].status = 'failed';
  details.sync(agentMessage);
  result.agentChangedStatusVisible = sheet.querySelector('.turn-agent-title small').textContent === '失败';
  agentMessage = structuredClone(agentMessage);
  Object.assign(agentMessage.details.agents[0],{ name:'Alpha 更新',task:'检查交互',status:'completed' });
  details.sync(agentMessage);
  result.agentChangedIdentityVisible = sheet.querySelector('.turn-agent-title strong').textContent === 'Alpha 更新'
    && sheet.querySelector('.agent-task').textContent === '检查交互';
  sheet.querySelector('.turn-back').click();
  agentObserver.observe(document.querySelector('.turn-view'),{ childList:true,subtree:true });
  agentMessage = structuredClone(agentMessage);
  agentMessage.details.agents[0].result = '列表无需显示的结果更新';
  details.sync(agentMessage);
  result.agentListHiddenResultMutations = agentObserver.takeRecords().length;
  agentObserver.disconnect();
  sheet.querySelector('.turn-agent').focus();
  agentMessage = structuredClone(agentMessage);
  agentMessage.details.agents[1].updatedAt = now;
  details.sync(agentMessage);
  const firstAgent = sheet.querySelector('.turn-agent');
  result.agentListTimestampVisible = firstAgent.querySelector('.turn-agent-name').firstChild.textContent === 'Beta'
    && firstAgent.querySelector('time').textContent === '刚刚';
  result.agentListFocusRetained = document.activeElement.dataset.turnItem === JSON.stringify({agentId:'alpha'});

  dialog.close();
  details.setActivityMode('hidden');
  markdownCalls = 0;
  const row = el('section');
  document.querySelector('#messages').append(row);
  details.progress(row,{ ...old,id:'collapsed' });
  result.collapsedMarkdownCalls = markdownCalls;
  row.querySelector('.turn-elapsed').click();
  result.expandedMarkdownCalls = markdownCalls;
  row.querySelector('.turn-earlier').click();
  result.earlierMarkdownCalls = markdownCalls;
  row.querySelector('.turn-earlier').click();
  row.querySelector('.turn-earlier').click();
  result.reopenMarkdownCalls = markdownCalls;
  const second = el('section');
  document.querySelector('#messages').append(second);
  details.progress(second,{ ...old,id:'preference' });
  markdownCalls = 0;
  details.setActivityMode('open');
  result.preferenceExpansionCalls = markdownCalls;

  const parent = el('div');
  const heading = el('h3','','旧标题');
  const stable = el('section');
  const control = el('button','','焦点');
  const text = el('p','','保留选择');
  stable.append(control,text);
  parent.append(heading,stable);
  document.body.append(parent);
  control.focus();
  selection.setBaseAndExtent(text.firstChild,0,text.firstChild,2);
  reconcileChildren(parent,[el('h3','','新标题'),stable]);
  result.reconcileFocusRetained = document.activeElement === control;
  result.reconcileSelectionRetained = selection.anchorNode === text.firstChild && selection.toString() === '保留';
  dialog.close();
  return result;
}
