import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';

async function startTask(page: Page) {
  const data = readFileSync(new URL('../../tests/fixtures/research_retrieval_case.json', import.meta.url), 'utf8');
  const { id } = await (await page.request.post('/api/conversations', {
    data: { title: '问答故障诊断' },
  })).json();
  const imported = await page.request.post('/api/sources/text', {
    data: { title: '固定问答故障样本', content: data, conversation_id: id },
  });
  expect(imported.status()).toBe(201);
  const source = await imported.json();
  const activated = await page.request.post(`/api/conversations/${id}/research-task`, {
    data: { auto_run: false, operation_id: 'experiment-start', goal: '内部文档问答经常答错，是否该加 reranker？', source_ids: [source.id] },
  });
  expect(activated.status()).toBe(201);
  const task = await activated.json();
  const base = `/api/research-tasks/${task.id}`;
  return { id, source, task, base };
}

test('legacy experiment results remain readable in the old UI but cannot be dispatched again', async ({ page }) => {
  const { task, base } = await startTask(page);
  const seed = await page.request.post('/api/__offline/research-experiment/history/' + task.id);
  expect(seed.ok()).toBeTruthy();
  const { id } = await seed.json();
  const response = await page.request.get(base + '/experiments');
  expect(response.status()).toBe(200);
  const collection = await response.json();
  expect(collection).toMatchObject({
    enabled: expect.any(Boolean),
    items: [{ id, legacy: true, series_id: null, case_count: 2, status: 'completed' }],
  });
  const [attempt] = collection.items;
  const detail = await (await page.request.get(base + '/experiments/' + id)).json();
  expect(detail.dataset.cases).toHaveLength(2);
  expect(detail.result).toEqual(attempt.result);
  await page.goto('/research/' + task.id + '?tab=experiments');
  await expect(page.getByRole('heading', { name: attempt.question })).toBeVisible();
  await expect(page.getByText(attempt.script_sha256.slice(0, 16) + '…', { exact: true })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'missing-from-context' })).toContainText('正确片段未进上下文');
  await expect(page.getByRole('row').filter({ hasText: 'visible-misused' })).toContainText('已有证据被误用');
  const denied = await page.request.post(base + '/experiments/' + id, {
    data: { action: 'reproduce', operation_id: 'read-only-history', expected_revision_id: task.head.id,
      expected_control_version: task.control_version },
  });
  expect(denied.status()).toBe(409);
  expect((await (await page.request.get(base + '/experiments')).json()).items).toEqual(collection.items);
});

test('research diagnoses two failures with a real isolated experiment and submits fixed evidence', async ({ page }) => {
  test.skip(process.env.KNOWLEDGEOPS_TEST_SANDBOX !== '1', 'requires the independent sandbox service');
  test.setTimeout(90000);
  const { id, source, task, base } = await startTask(page);
  const post = async (request_key: string, content: string) => {
    const result = await page.request.post(`/api/conversations/${id}/messages`, { data: { request_key, content } });
    expect(result.status()).toBe(202);
    return await result.json();
  };
  const first = await post('experiment-explore', '请分析固定样本并设计能判断两类原因的检查。');
  const events = `/api/runs/${first.id}/events`;
  await page.goto(`/chat/${id}`);
  const lastEventId = await page.evaluate((path) => new Promise<string>((resolve, reject) => {
    const stream = new EventSource(path);
    stream.addEventListener('progress', (event: MessageEvent<string>) => {
      stream.close();
      resolve(event.lastEventId);
    }, { once: true });
    stream.addEventListener('error', () => {
      stream.close();
      reject(new Error('progress stream disconnected before its first event'));
    }, { once: true });
  }), events);
  expect(Number(lastEventId)).toBeGreaterThan(0);
  const explore = await page.request.post(`/api/__offline/research-experiment/run/${first.id}?source_id=${source.id}`);
  expect(await explore.json()).toMatchObject({ status: 'completed' });
  const replay = await page.request.get(events, { headers: { 'Last-Event-ID': lastEventId } });
  const eventText = await replay.text();
  const subsequent = [...eventText.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]));
  expect(subsequent.length).toBeGreaterThan(0);
  expect(subsequent.every((sequence) => sequence > Number(lastEventId))).toBe(true);
  expect(eventText).toContain('event: closed');
  const [draft] = await (await page.request.get(base + '/experiment-series')).json();
  expect(draft.status).toBe('draft');
  const seriesPath = base + '/experiment-series/' + draft.id;
  const detail = await (await page.request.get(seriesPath)).json();
  expect(detail.verifier_script).toContain('observed_context');
  expect(detail.input_manifest).toMatchObject([{ name: 'cases.json', version_id: source.version_id }]);
  const latest = await (await page.request.get(base)).json();
  const locked = await page.request.post(seriesPath + '/lock', {
    data: { operation_id: 'experiment-lock', expected_control_version: latest.control_version },
  });
  expect(locked.status()).toBe(200);
  expect(await locked.json()).toMatchObject({ status: 'locked', verifier_sha256: draft.verifier_sha256 });
  const proposal = await post('experiment-propose', '裁判已锁定，请提出第 1 轮实验。');
  const prepared = await page.request.post(
    '/api/__offline/research-experiment/run/' + proposal.id + '?source_id=' + source.id + '&series_id=' + draft.id,
  );
  expect(await prepared.json()).toMatchObject({ status: 'completed' });
  const listAttempts = async () => (await (await page.request.get(base + '/experiments')).json()).items;
  const [attempt] = await listAttempts();
  expect(attempt).toMatchObject({ legacy: false, series_id: draft.id, status: 'awaiting_approval' });
  await page.goto('/research/' + task.id + '?tab=experiments');
  const approveAndExecute = async (attemptId: string) => {
    await page.getByRole('button', { name: '审批实验', exact: true }).click();
    const approval = page.getByRole('dialog', { name: '审批实验' });
    const approved = page.waitForResponse(response => response.request().method() === 'POST'
      && response.url().endsWith('/experiments/' + attemptId));
    await approval.getByRole('button', { name: '确认批准固定输入' }).click();
    expect((await approved).status()).toBe(200);
    await expect(approval).toHaveCount(0);
    const run = await page.request.post('/api/__offline/research-experiment/execute/' + attemptId);
    expect(run.ok()).toBeTruthy();
    const completed = await (await page.request.get(base + '/experiments/' + attemptId)).json();
    expect(completed).toMatchObject({ status: 'completed', exit_code: 0,
      metrics: { values: { hit_count: 2, missing: 1, misused: 1 } } });
    const cases = await page.request.get(base + '/experiments/' + attemptId + '/artifacts/cases.json');
    expect(cases.status()).toBe(200);
    expect(await cases.json()).toEqual({
      'missing-from-context': { observed: false, reranked: true, fault: 'retrieval_or_context_selection' },
      'visible-misused': { observed: true, reranked: true, fault: 'answer_misuse' },
    });
    return completed;
  };
  const completed = await approveAndExecute(attempt.id);
  expect(completed.verdict).toBe('keep');
  await page.reload();
  await page.getByRole('link', { name: /查看实验回执和全部指标/ }).click();
  await expect(page.getByRole('heading', { name: '独立实验结果' })).toBeVisible();
  await expect(page.getByText('输入 SHA256 · ' + completed.input_sha256)).toBeVisible();
  await page.goBack();
  await page.getByRole('button', { name: '准备复现', exact: true }).click();
  await page.getByRole('dialog', { name: '准备复现' }).getByRole('button', { name: '确认操作' }).click();
  await expect(page.getByRole('dialog', { name: '准备复现' })).toHaveCount(0);
  const [reproduced] = await listAttempts();
  expect(reproduced).toMatchObject({
    status: 'awaiting_approval', reproduced_from: attempt.id,
    input_sha256: attempt.input_sha256, script_sha256: attempt.script_sha256, image: attempt.image,
  });
  expect(reproduced.id).not.toBe(attempt.id);
  const reproduction = await approveAndExecute(reproduced.id);
  expect(reproduction.metrics.values).toEqual(completed.metrics.values);
  expect(reproduction.verdict).toBe('discard');

  const final = await post('experiment-interpret', '核对真实实验结果，修订建议并提交成果。');
  const execution = await page.request.post(
    `/api/__offline/research-experiment/run/${final.id}?source_id=${source.id}&attempt=${attempt.id}`,
  );
  expect(await execution.json()).toMatchObject({ status: 'completed', outcome: { kind: 'research_delivery' } });
  await page.goto('/research/' + task.id + '?tab=map');
  const node = page.getByRole('article').filter({ has: page.getByRole('heading', { name: draft.title }) });
  await expect(node.getByText('只对候选中已有正确片段但被截断的案例试点重排；已有证据被回答误用时，优先核对生成约束。')).toBeVisible();
  await expect(node.getByRole('link', { name: '固定问答故障样本' })).toBeVisible();
  await expect(node.locator('a[href$="/evidence/' + completed.evidence_id + '"]')).toBeVisible();
  await page.goto('/chat/' + id);
  const card = page.getByRole('region', { name: '本次产出与变更' }).last();
  await expect(page.getByRole('link', { name: '查看研发成果', exact: true })).toHaveCount(0);
  await card.getByRole('button', { name: '展开', exact: true }).click();
  await card.getByRole('link', { name: '查看成果', exact: true }).click();
  const preview = page.getByRole('region', { name: '资料查看器' });
  await expect(preview.getByRole('heading', { name: '问答错因诊断与重排建议' })).toBeVisible();
  await preview.getByRole('link', { name: '全屏打开' }).click();
  const review = page.getByRole('article').filter({
    has: page.getByRole('heading', { name: '问答错因诊断与重排建议' }),
  });
  await expect(review.getByText('待验收', { exact: true })).toBeVisible();
  await expect(review.getByText(/夹具只改变排序/)).toBeVisible();
  const reason = '已分别回查资料、实验回执和修订建议。';
  await review.getByRole('textbox', { name: /验收备注/ }).fill(reason);
  const receipt = page.waitForResponse(response => response.url().endsWith('/review') && response.request().method() === 'POST');
  await review.getByRole('button', { name: /通过验收/ }).click();
  const accepted = await receipt;
  expect(accepted.request().postDataJSON().reason).toBe(reason);
  expect((await accepted.json()).acceptance_commit_id).toBeTruthy();
  await expect(review.getByRole('button', { name: /一键转为知识库草稿/ })).toBeVisible();
  expect((await (await page.request.get(base)).json()).status).toBe('completed');
});
