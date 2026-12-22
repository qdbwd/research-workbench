import { expect, it } from 'vitest';
import { deriveGrantBudgets, parseInteger, premiseSeries, type Series } from './experimentApi';

it('F05 独立额度、零重试与严格整数边界', () => {
  expect(deriveGrantBudgets(8)).toEqual({ model_requests: 48, tool_calls: 96, searches: 0, active_seconds: 2400 });
  expect(parseInteger('0', 0, 2, '重试')).toBe(0);
  for (const bad of ['', ' ', '0.3', '3', '-1']) expect(() => parseInteger(bad, 0, 2, '重试')).toThrow();
});

it('F06 前提锁只关联本节点及后代的在途运行或构思中的自动迭代', () => {
  const nodes = [{id:'a'}, {id:'b',parent_id:'a'}, {id:'c',parent_id:'b'}, {id:'d'}];
  const series = (target_node_id: string, status: string, enabled = false) =>
    ({target_node_id, run_counts: {[status]:1}, auto_loop_config:{enabled}} as unknown as Series);
  const items = [series('d','running'), series('b','awaiting_approval'), series('a','unknown'),
    series('c','approved'), series('b','completed',true)];
  expect(premiseSeries('a',nodes,items)).toEqual(items.slice(3));
});

it('P2-2 前提锁反查不跳往有滞留计数的归档系列', () => {
  const series: Series = {
    id:'archived',branch_id:'b',target_node_id:'node',title:'历史',goal:'对照',design_plan:null,status:'archived',
    runtime_profile:'cpu-lite',verifier_mode:'cpu-lite',asset_mounts:[],
    runner_kind:'python-sandbox-v1',timeout_seconds:30,metric_spec:{primary_metric:'score',direction:'maximize',constraints:[],seed:0},
    verifier_sha256:'',baseline_experiment_id:null,input_manifest:[],auto_loop_config:{enabled:true},auto_loop_usage:null,
    run_counts:{running:1},best_summary:null,locked_at:null,created_at:'2026-12-15',
  };
  expect(premiseSeries('node',[{id:'node'}],[series])).toEqual([]);
});
