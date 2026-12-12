"""正式提交只由用户产生，使用真实 API、隔离 PG 与固定资料。"""

from fixtures.research_revisions import append_legacy_brief
from test_api_worker import client as api_client
from test_api_worker import services as api_services

client = api_client
services = api_services


def _manuals(client):
    titles = ["值班操作手册", "服务探针说明", "试点前故障复盘", "试点问答失败记录"]
    return [client.post("/api/sources/text", json={"title": title, "content": f"{title}：核对现行值班规程。"}).json()["id"]
            for title in titles]


def test_cancel_fork_restart_and_archive_retains_history(client, services):
    chat = client.post('/api/conversations', json={}).json()
    conversation = f"/api/conversations/{chat['id']}"
    task = client.post(conversation + '/research-task', json={
        "auto_run": False, "source_ids": _manuals(client),
        'operation_id': 'begin', 'goal': '验证内部试点的恢复路径',
    }).json()
    base = f"/api/research-tasks/{task['id']}"
    main = f"{base}/branches/{task['main_branch_id']}"
    preview = client.get(main + '/commit-preview').json()
    blocked = client.post(main + '/archive', json={
        'operation_id': 'protect-writing', 'expected_revision_id': task['head']['id'],
    })
    assert blocked.status_code == 409 and blocked.json()['code'] == 'branch_in_use'
    saved = client.post(main + '/commits', json={
        'operation_id': 'save', 'message': '冻结试点依据', 'preview_hash': preview['preview_hash'],
    })
    assert saved.status_code == 201, saved.text
    commit = saved.json()
    previous = client.post(conversation + '/messages', json={
        'request_key': 'old-run', 'content': '先调查原始候选。',
    }).json()
    stopped = client.post(base + '/control', json={
        'operation_id': 'stop', 'expected_control_version': 1, 'action': 'cancel',
    }).json()
    assert stopped['status'] == 'closed'
    old_messages = client.get(conversation + '/messages').json()
    fork = client.post(base + '/branches', json={
        'operation_id': 'fork', 'source_commit_id': commit['id'], 'name': '复核范围后继续',
    }).json()
    restart_url = f"{base}/branches/{fork['id']}/restart"
    body = {'operation_id': 'restart', 'expected_control_version': stopped['control_version']}
    started = client.post(restart_url, json=body)
    assert started.status_code == 200, started.text
    assert started.json()['status'] == 'open'
    assert started.json()['write_branch_id'] == fork['id']
    assert client.post(restart_url, json=body).json() == started.json()
    assert client.get(conversation + '/messages').json() == old_messages
    assert services.jobs.get_run(previous['id'])['status'] == 'cancelled'
    assert services.jobs.claim('no-implicit-restart') is None

    current = client.get(base + '/branches').json()['items'][0]
    archive_request = {'operation_id': 'archive', 'expected_revision_id': current['head']['id']}
    archived = client.post(main + '/archive', json=archive_request)
    assert archived.status_code == 200, archived.text
    assert archived.json()['archived_at']
    assert client.post(main + '/archive', json=archive_request).json() == archived.json()
    assert client.get(main + '/commits/' + commit['id']).json() == commit
    assert client.get(main + '/commits').json()['items'][0]['id'] == commit['id']
    blocked = client.post(base + '/write-branch', json={
        'operation_id': 'return', 'branch_id': task['main_branch_id'],
        'expected_write_version': started.json()['write_version'],
    })
    assert blocked.status_code == 409 and blocked.json()['code'] == 'branch_archived'
    assert client.get(main + '/commit-preview').status_code == 409
    copied = client.post(base + '/branches', json={
        'operation_id': 'fork-archived', 'source_commit_id': commit['id'], 'name': '另一条验证路线',
    })
    assert copied.status_code == 201 and copied.json()['head']['state'] == commit['snapshot']['revision']['state']
    pinned = commit['snapshot']['material_refs'][0]['source_version_id']
    assert pinned
    resumed_conversation = f"/api/conversations/{started.json()['home_conversation_id']}"
    assert resumed_conversation != conversation
    assert client.get(resumed_conversation + '/research-task').json()['id'] == task['id']
    sent = client.post(resumed_conversation + '/messages', json={
        'request_key': 'new-run', 'content': '从固定的试点范围重新核对。',
    }).json()
    assert sent['input']['research']['branch_id'] == fork['id']
    assert sent['id'] != previous['id']


def test_write_branch_switch_waits_for_admitted_run_and_routes_next_message(client, services):
    from knowledgeops_agent.persistence.models import Run
    from knowledgeops_agent.research.execution import active_binding

    chat = client.post('/api/conversations', json={}).json()
    conversation = f"/api/conversations/{chat['id']}"
    task = client.post(conversation + '/research-task', json={
        "auto_run": False, "source_ids": _manuals(client),
        'operation_id': 'begin', 'goal': '验证内部试点的两条研究路线',
    }).json()
    base = f"/api/research-tasks/{task['id']}"
    main = f"{base}/branches/{task['main_branch_id']}"
    preview = client.get(main + '/commit-preview').json()
    commit = client.post(main + '/commits', json={
        'operation_id': 'fixed', 'message': '固定试点范围', 'preview_hash': preview['preview_hash'],
    }).json()
    fork = client.post(base + '/branches', json={
        'operation_id': 'fork', 'name': '复核候选', 'source_commit_id': commit['id'],
    }).json()
    original = client.post(conversation + '/messages', json={
        'request_key': 'message-old', 'content': '主线先核对证据来源。',
    })
    assert original.status_code == 202, original.text
    original_id = original.json()['id']
    command = {'operation_id': 'select-fork', 'expected_write_version': 1, 'branch_id': fork['id'],
               'conversation_mode': 'new_clean'}
    blocked = client.post(base + '/write-branch', json=command)
    assert blocked.status_code == 409 and blocked.json()['code'] == 'task_busy'
    with services.sessions() as session:
        old = session.get(Run, original_id).input_data['research']
        assert active_binding(session, old).id == task['main_branch_id']
    for action, version, status in [('pause', 1, 'paused'), ('resume', 2, 'open')]:
        response = client.post(base + '/control', json={
            'action': action, 'operation_id': action, 'expected_control_version': version,
        })
        assert response.status_code == 200, response.text
        assert response.json()['status'] == status
    resumed = services.jobs.get_run(original_id)
    assert resumed['status'] == 'queued'
    assert resumed['checkpoint_id'] == original.json()['checkpoint_id']
    assert resumed['input']['research'] == {**old, 'control_version': 3}

    services.jobs.cancel(original_id)
    absent = client.post(base + '/write-branch', json={**command, 'conversation_mode': 'use_existing'})
    assert absent.status_code == 409 and absent.json()['code'] == 'branch_has_no_conversation'
    changed = client.post(base + '/write-branch', json=command)
    assert changed.status_code == 200, changed.text
    next_task = changed.json()['task']
    assert next_task['write_branch_id'] == fork['id']
    assert next_task['head']['id'] == fork['head']['id']
    assert next_task['control_version'] == resumed['input']['research']['control_version'] + 1
    assert client.post(base + '/write-branch', json=command).json() == changed.json()
    current = client.get(conversation + '/research-task').json()
    assert current['workbench']['git']['branch_name'] == current['conversation_branch_name'] == 'main'
    assert current['conversation_role'] == 'active'
    stale = client.post(base + '/write-branch', json={**command, 'operation_id': 'stale', 'branch_id': task['main_branch_id']})
    assert stale.status_code == 409 and stale.json()['code'] == 'write_branch_conflict'
    # EXEC-25 B1：多分支活跃会话均可直接写入并各自绑定所属分支（不再被 writing_branch 硬锁 409）。
    foreign = client.post(conversation + '/messages', json={'request_key': 'main-parallel-window', 'content': '旧分支窗口继续推进'})
    assert foreign.status_code == 202, foreign.text
    with services.sessions() as session:
        assert active_binding(session, session.get(Run, foreign.json()['id']).input_data['research']).id == task['main_branch_id']
    services.jobs.cancel(foreign.json()['id'])
    entered = f"/api/conversations/{changed.json()['conversation']['id']}"
    next_message = client.post(entered + '/messages', json={
        'request_key': 'message-new', 'content': '分支里核对候选排序。',
    })
    assert next_message.status_code == 202, next_message.text
    with services.sessions() as session:
        run = session.get(Run, next_message.json()['id'])
        assert active_binding(session, run.input_data['research']).id == fork['id']
        assert session.get(Run, original_id).input_data['research'] == resumed['input']['research']
    repeated = client.post(conversation + '/messages', json={
        'request_key': 'message-old', 'content': '主线先核对证据来源。',
    })
    assert repeated.json()['id'] == original_id


def test_commit_preview_blocks_stale_progress_and_can_fork_frozen_case(client, services):
    chat = client.post('/api/conversations', json={}).json()
    task = client.post(f"/api/conversations/{chat['id']}/research-task", json={
        "auto_run": False, "source_ids": _manuals(client),
        'operation_id': 'begin', 'goal': '研发运维问答助手能否进入内部试点',
    }).json()
    base = f"/api/research-tasks/{task['id']}"
    branch = f"{base}/branches/{task['main_branch_id']}"
    assert client.get(branch + '/commits').json() == {'items': []}
    preview = client.get(branch + '/commit-preview').json()
    assert {item['title'] for item in preview['snapshot']['material_refs']} == {
        '值班操作手册', '服务探针说明', '试点前故障复盘', '试点问答失败记录',
    }
    append_legacy_brief(services, task, {'next_action': '核对规程来源'})
    body = {'operation_id': 'save', 'message': '固定基线', 'preview_hash': preview['preview_hash']}
    assert client.post(branch + '/commits', json=body).json()['code'] == 'commit_conflict'
    preview = client.get(branch + '/commit-preview').json()
    body['preview_hash'] = preview['preview_hash']
    accepted = client.post(branch + '/commits', json=body)
    assert accepted.status_code == 201, accepted.text
    commit = accepted.json()
    assert client.post(branch + '/commits', json=body).json() == commit
    assert commit['number'] == 1
    assert commit['snapshot']['revision']['state']['brief']['next_action'] == '核对规程来源'

    created = client.post(base + '/branches', json={
        'operation_id': 'fork', 'source_commit_id': commit['id'], 'name': '重排对照',
    })
    assert created.status_code == 201, created.text
    fork = created.json()
    assert fork['head']['state'] == commit['snapshot']['revision']['state']
    assert client.get(base).json()['head']['id'] == commit['revision_id']
    fork_url = f"{base}/branches/{fork['id']}"
    fork_preview = client.get(fork_url + '/commit-preview').json()
    chosen = client.post(fork_url + '/commits', json={
        'operation_id': 'fork-save', 'message': '保留对照起点', 'preview_hash': fork_preview['preview_hash'],
    }).json()
    diff = client.get(f"{base}/commit-comparison", params={'before': commit['id'], 'after': chosen['id']}).json()
    assert diff['common_commit_id'] == commit['id']
    assert diff['map']['changes'] == []
    assert client.get(branch + '/commits/' + commit['id']).json() == commit


def test_unarchive_branch_restores_active_without_reviving_permits_or_switching_writer(client, services):
    """解除归档仅清空 archived_at：不复活旧 revoked 授权，不抢占当前 writing_branch_id，且支持幂等与并发校验。"""
    from knowledgeops_agent.persistence.models import ResearchPermit

    chat = client.post('/api/conversations', json={}).json()
    task = client.post(f"/api/conversations/{chat['id']}/research-task", json={
        "auto_run": False, "source_ids": _manuals(client),
        'operation_id': 'begin-unarchive', 'goal': '验证分支归档恢复边界',
    }).json()
    base = f"/api/research-tasks/{task['id']}"
    main_id = task['main_branch_id']
    main_url = f"{base}/branches/{main_id}"

    # 1. 创建提交并 Fork 出新分支，把写入切到新分支
    preview = client.get(main_url + '/commit-preview').json()
    commit = client.post(main_url + '/commits', json={
        'operation_id': 'commit-1', 'message': '基线提交', 'preview_hash': preview['preview_hash'],
    }).json()
    forked = client.post(base + '/branches', json={
        'operation_id': 'fork-alt', 'source_commit_id': commit['id'], 'name': 'alt-branch',
    }).json()

    # 在 main 分支上先创建一条已撤回的旧 Permit（模拟归档前存在的授权）
    with services.sessions.begin() as session:
        session.add(ResearchPermit(
            id='permit-old-main',
            task_id=task['id'],
            branch_id=main_id,
            scope_revision_id=task['head']['id'],
            status='active',
            budgets={'model_requests': 5, 'tool_calls': 10, 'searches': 0, 'active_seconds': 60},
            usage={'model_requests': 0, 'tool_calls': 0, 'searches': 0, 'active_ms': 0},
        ))

    switched = client.post(base + '/write-branch', json={
        'operation_id': 'switch-to-alt', 'branch_id': forked['id'], 'expected_write_version': task['write_version'],
        'conversation_mode': 'new_clean',
    })
    assert switched.status_code == 200, switched.text
    current_task = switched.json()['task']
    assert current_task['write_branch_id'] == forked['id']

    # 2. 归档 main 分支 -> 旧 Permit 被撤回
    archived = client.post(main_url + '/archive', json={
        'operation_id': 'archive-main', 'expected_revision_id': task['head']['id'],
    })
    assert archived.status_code == 200, archived.text
    assert archived.json()['archived_at'] is not None
    with services.sessions() as session:
        assert session.get(ResearchPermit, 'permit-old-main').status == 'revoked'

    # 3. 过期版本恢复 -> 409 Conflict
    stale = client.post(main_url + '/unarchive', json={
        'operation_id': 'unarchive-stale', 'expected_revision_id': '00000000-0000-4000-8000-000000000000',
    })
    assert stale.status_code == 409 and stale.json()['code'] == 'branch_conflict'

    # 4. 正常恢复 + 幂等重放
    restored = client.post(main_url + '/unarchive', json={
        'operation_id': 'unarchive-main', 'expected_revision_id': task['head']['id'],
    })
    assert restored.status_code == 200, restored.text
    assert restored.json()['archived_at'] is None
    assert client.post(main_url + '/unarchive', json={
        'operation_id': 'unarchive-main', 'expected_revision_id': task['head']['id'],
    }).json() == restored.json()

    # 5. 验证 3 条恢复边界：旧 Permit 仍为 revoked、写入分支仍为 alt-branch、恢复后可再次切回写入
    with services.sessions() as session:
        assert session.get(ResearchPermit, 'permit-old-main').status == 'revoked'
    after_task = client.get(base).json()
    assert after_task['write_branch_id'] == forked['id']

    switched_back = client.post(base + '/write-branch', json={
        'operation_id': 'switch-back-main', 'branch_id': main_id, 'expected_write_version': after_task['write_version'],
    })
    assert switched_back.status_code == 200, switched_back.text
    assert switched_back.json()['task']['write_branch_id'] == main_id
    assert switched_back.json()['conversation']['id'] == chat['id']


def _start_snapshot_task(client):
    chat = client.post('/api/conversations', json={'title': '快照验证'}).json()
    route = f"/api/conversations/{chat['id']}"
    task = client.post(route + '/research-task', json={"auto_run": False, 'operation_id': 'start', 'goal': '验证方案'}).json()
    base = f"/api/research-tasks/{task['id']}"
    return route, task, base, f"{base}/branches/{task['main_branch_id']}"


def _save_snapshot(client, branch, operation_id, **fields):
    preview = client.get(branch + '/commit-preview').json()
    response = client.post(branch + '/commits', json={
        'operation_id': operation_id, 'preview_hash': preview['preview_hash'], **fields,
    })
    assert response.status_code == 201, response.text
    return response.json()


def test_snapshot_preview_rejects_empty_commit_and_generates_message(client, services):
    _, task, base, branch = _start_snapshot_task(client)
    assert client.get(branch + '/working-diff').json()['has_changes'] is True
    first = _save_snapshot(client, branch, 'base', message='手动摘要')
    assert first['message'] == '手动摘要'
    assert first['short_hash'] == first['snapshot_hash'][:7]
    initial = client.get(branch + '/commit-preview').json()
    assert initial['has_changes'] is False
    assert client.get(branch + '/working-diff').json()['has_changes'] is False
    empty = client.post(branch + '/commits', json={
        'operation_id': 'empty', 'preview_hash': initial['preview_hash'],
    })
    assert empty.status_code == 409 and empty.json()['code'] == 'nothing_to_commit'
    append_legacy_brief(services, task, {'scope': '扩大试点范围'})
    changed = client.get(branch + '/commit-preview').json()
    assert changed['has_changes'] is True
    second = _save_snapshot(client, branch, 'automatic')
    assert second['message'] == changed['auto_message']
    assert '简报' in second['message']
    branch_row = client.get(base + '/branches').json()['items'][0]
    assert [item['short_hash'] for item in branch_row['commits']] == [second['short_hash'], first['short_hash']]


def test_snapshot_comparison_swaps_head_and_commit_across_branches(client, services):
    _, task, base, branch = _start_snapshot_task(client)
    first = _save_snapshot(client, branch, 'base', message='主分支起点')
    forked = client.post(base + '/branches', json={
        'operation_id': 'fork', 'source_commit_id': first['id'], 'name': '对照',
    }).json()
    assert forked['fork_source'] == {'branch_name': 'main', 'commit_id': first['id'], 'short_hash': first['short_hash']}
    append_legacy_brief(services, task, {'scope': '子分支范围'}, branch_id=forked['id'])
    head_id = f"head:{forked['id']}"
    compare = base + '/commit-comparison'
    forward = client.get(compare, params={'before': first['id'], 'after': head_id})
    reverse = client.get(compare, params={'before': head_id, 'after': first['id']})
    assert forward.status_code == reverse.status_code == 200
    left, right = forward.json(), reverse.json()
    assert left['common_commit_id'] == right['common_commit_id'] == first['id']
    assert left['before'] == right['after'] and left['after'] == right['before']
    assert left['after']['id'] == head_id and left['after']['short_hash'] is None
    assert left['before']['snapshot']['revision']['id'] == first['revision_id']
    assert left['brief_diff'] == [{'field': 'scope', 'label': '范围', 'before': '', 'after': '子分支范围'}]
    assert right['brief_diff'][0]['before'] == '子分支范围'
    assert right['brief_diff'][0]['after'] == ''


def test_snapshot_diff_projects_all_four_asset_kinds():
    from knowledgeops_agent.research.commits import _compare

    before = {'revision': {'state': {'brief': {}, 'phase': 'exploration'}}, 'map': {'nodes': []},
              'experiments': [{'id': 'exp', 'receipt': {'value': 1}}], 'deliveries': [],
              'material_refs': [{'source_version_id': 'material'}], 'knowledge_refs': []}
    after = {**before, 'revision': {'state': {'brief': {}, 'phase': 'validation'}},
             'experiments': [{'id': 'exp', 'receipt': {'value': 2}}], 'deliveries': [{'id': 'delivery'}],
             'material_refs': [], 'knowledge_refs': [{'knowledge_version_id': 'knowledge'}]}
    diff = _compare(before, after)
    assert diff['brief_diff'][0]['field'] == 'phase'
    assert diff['experiments'][0]['before']['receipt']['value'] == 1
    assert diff['experiments'][0]['after']['receipt']['value'] == 2
    assert diff['materials'][0]['after'] is None
    assert diff['knowledge'][0]['before'] is None
    assert diff['deliveries'][0]['after'] == {'id': 'delivery'}


def test_restore_appends_and_keeps_later_history(client, services):
    from knowledgeops_agent.persistence.models import (
        ResearchDelivery,
        ResearchExperiment,
        ResearchPermit,
    )

    _, task, base, branch = _start_snapshot_task(client)
    first = _save_snapshot(client, branch, 'base', message='基线')
    changed = append_legacy_brief(services, task, {'scope': '后续固定范围'})
    second = _save_snapshot(client, branch, 'second', message='后续快照')
    with services.sessions.begin() as session:
        session.add(ResearchExperiment(
            id='later-experiment', branch_id=task['main_branch_id'], source_revision_id=changed['head']['id'],
            source_control_version=changed['control_version'], propose_run_id='fixed-run', specification={},
            status='completed', receipt={'observations': '实验回执'},
        ))
        session.add(ResearchDelivery(
            id='later-delivery', branch_id=task['main_branch_id'], source_revision_id=changed['head']['id'],
            submit_run_id='fixed-run', status='changes_requested', drain_state='settled',
            content={'title': '后续交付', 'diagnosis': '固定诊断', 'recommendations': '验证建议'},
        ))
        session.add(ResearchPermit(
            id='restore-permit', task_id=task['id'], branch_id=task['main_branch_id'],
            scope_revision_id=changed['head']['id'], status='active', budgets={}, usage={},
        ))
    body = {'operation_id': 'restore', 'expected_control_version': changed['control_version'],
            'expected_revision_id': second['revision_id'], 'commit_id': first['id']}
    result = client.post(branch + '/restore', json=body)
    assert result.status_code == 200, result.text
    restored = result.json()
    assert restored['head']['origin'] == 'restore'
    assert restored['head']['parent_revision_id'] == second['revision_id']
    assert restored['head']['state']['brief']['scope'] == ''
    assert client.post(branch + '/restore', json=body).json() == restored
    stale = client.post(branch + '/restore', json={**body, 'operation_id': 'stale'})
    assert stale.status_code == 409 and stale.json()['code'] == 'revision_conflict'
    with services.sessions() as session:
        assert session.get(ResearchPermit, 'restore-permit').status == 'revoked'
        assert session.get(ResearchExperiment, 'later-experiment').receipt == {'observations': '实验回执'}
        assert session.get(ResearchDelivery, 'later-delivery').content['diagnosis'] == '固定诊断'
    discard = client.post(branch + '/restore', json={
        'operation_id': 'discard', 'expected_control_version': restored['control_version'],
        'expected_revision_id': restored['head']['id'],
    })
    assert discard.status_code == 200, discard.text
    assert discard.json()['head']['state']['brief']['scope'] == '后续固定范围'
    assert [row['id'] for row in client.get(branch + '/commits').json()['items']] == [second['id'], first['id']]
    stopped = client.post(base + '/control', json={
        'operation_id': 'pause', 'action': 'pause',
        'expected_control_version': discard.json()['control_version'],
    }).json()
    blocked = client.post(branch + '/restore', json={
        'operation_id': 'closed', 'expected_control_version': stopped['control_version'],
        'expected_revision_id': stopped['head']['id'],
    })
    assert blocked.status_code == 409 and blocked.json()['code'] == 'task_unavailable'


def test_unbind_preserves_chat_history_and_new_conversation_uses_selected_branch(client, services):
    from knowledgeops_agent.persistence.models import ResearchPermit

    chat, task, base, branch = _start_snapshot_task(client)
    fixed = _save_snapshot(client, branch, 'base', message='基线')
    forked = client.post(base + '/branches', json={
        'operation_id': 'fork', 'source_commit_id': fixed['id'], 'name': '复核',
    }).json()
    with services.sessions.begin() as session:
        session.add(ResearchPermit(
            id='unbind-permit', task_id=task['id'], branch_id=task['main_branch_id'],
            scope_revision_id=task['head']['id'], status='active', budgets={}, usage={},
        ))
    old_messages = client.get(chat + '/messages').json()
    unbind = base + '/conversation/unbind'
    command = {'operation_id': 'unbind', 'expected_control_version': task['control_version']}
    response = client.post(unbind, json=command)
    assert response.status_code == 200, response.text
    detached = response.json()
    assert detached['home_conversation_id'] is None
    assert client.post(unbind, json=command).json() == detached
    assert client.get(chat + '/research-task').json()['conversation_role'] == 'history'
    assert client.get(chat + '/messages').json() == old_messages
    with services.sessions() as session:
        assert session.get(ResearchPermit, 'unbind-permit').status == 'revoked'
    bind = base + '/conversation/bind'
    command = {'operation_id': 'bind', 'expected_control_version': detached['control_version'],
               'mode': 'new', 'branch_id': forked['id']}
    response = client.post(bind, json=command)
    assert response.status_code == 200, response.text
    result = response.json()
    assert client.post(bind, json=command).json() == result
    assert result['task']['write_branch_id'] == forked['id']
    assert result['task']['write_version'] == task['write_version'] + 1
    new_chat = f"/api/conversations/{result['conversation']['id']}"
    assert client.get(new_chat + '/messages').json() == []
    assert client.get(new_chat + '/research-task').json()['id'] == task['id']


def test_conversation_binding_rejects_busy_archived_and_owned_targets(client, services):
    from knowledgeops_agent.persistence.models import Conversation, utcnow

    chat, task, base, branch = _start_snapshot_task(client)
    fixed = _save_snapshot(client, branch, 'base', message='基线')
    queued = client.post(chat + '/messages', json={'request_key': 'busy', 'content': '等待运行'}).json()
    command = {'operation_id': 'undo', 'expected_control_version': task['control_version']}
    blocked = client.post(base + '/conversation/unbind', json=command)
    assert blocked.status_code == 409 and blocked.json()['code'] == 'task_busy'
    restore = client.post(branch + '/restore', json={
        **command, 'expected_revision_id': queued['input']['research']['research_revision_id'],
        'commit_id': fixed['id'],
    })
    assert restore.status_code == 409 and restore.json()['code'] == 'branch_busy'
    services.jobs.cancel(queued['id'])

    archived = client.post('/api/conversations', json={'title': '已归档会话'}).json()['id']
    with services.sessions.begin() as session:
        session.get(Conversation, archived).archived_at = utcnow()
    occupied_route, _, _, _ = _start_snapshot_task(client)
    target = client.post('/api/conversations', json={'title': '目标会话'}).json()['id']
    bind = base + '/conversation/bind'
    target_run = client.post(f'/api/conversations/{target}/messages', json={
        'request_key': 'target-busy', 'content': '目标会话仍在执行',
    }).json()
    busy = client.post(bind, json={**command, 'mode': 'existing', 'conversation_id': target})
    assert busy.status_code == 409 and busy.json()['code'] == 'conversation_not_in_branch'
    assert client.get(chat + '/research-task').json()['id'] == task['id']
    services.jobs.cancel(target_run['id'])
    for conversation_id in [archived, occupied_route.split('/')[-1], target]:
        response = client.post(bind, json={
            **command, 'operation_id': conversation_id, 'mode': 'existing', 'conversation_id': conversation_id,
        })
        assert response.status_code == 409 and response.json()['code'] == 'conversation_not_in_branch'
    fresh = client.post(bind, json={**command, 'operation_id': 'fresh', 'mode': 'new'})
    assert fresh.status_code == 200, fresh.text
    current = fresh.json()
    with services.sessions.begin() as session:
        session.get(Conversation, chat.split('/')[-1]).archived_at = utcnow()
    response = client.post(bind, json={
        'operation_id': 'archived-history', 'expected_control_version': current['task']['control_version'],
        'mode': 'existing', 'conversation_id': chat.split('/')[-1],
    })
    assert response.status_code == 409 and response.json()['code'] == 'conversation_unavailable'


def test_binding_reopens_closed_task_into_unused_fork(client):
    _, task, base, branch = _start_snapshot_task(client)
    fixed = _save_snapshot(client, branch, 'base', message='基线')
    closed = client.post(base + '/control', json={
        'operation_id': 'cancel', 'action': 'cancel', 'expected_control_version': task['control_version'],
    }).json()
    forked = client.post(base + '/branches', json={
        'operation_id': 'fork', 'source_commit_id': fixed['id'], 'name': '下一轮试点',
    }).json()
    body = {'operation_id': 'reopen', 'mode': 'new', 'expected_control_version': closed['control_version']}
    rejected = client.post(base + '/conversation/bind', json={**body, 'branch_id': task['main_branch_id']})
    assert rejected.status_code == 409 and rejected.json()['code'] == 'branch_not_new'
    bound = client.post(base + '/conversation/bind', json={**body, 'branch_id': forked['id']})
    assert bound.status_code == 200, bound.text
    assert bound.json()['task']['status'] == 'open'
    assert bound.json()['task']['write_branch_id'] == forked['id']


def test_detached_task_can_bind_to_ordinary_conversation(client):
    chat = client.post('/api/conversations', json={}).json()['id']
    task = client.post(f'/api/conversations/{chat}/research-task', json={
        "auto_run": False, "source_ids": _manuals(client),
        'operation_id': 'start', 'goal': '保留固定材料',
    }).json()
    base = f"/api/research-tasks/{task['id']}"
    commit = _save_snapshot(client, f"{base}/branches/{task['main_branch_id']}", 'origin', message='材料起点')
    route = base + '/conversation'
    detached = client.post(route + '/unbind', json={
        'operation_id': 'detach', 'expected_control_version': task['control_version'],
    })
    assert detached.status_code == 200, detached.text
    branches = f"{base}/branches/{task['main_branch_id']}"
    workspace = client.get(branches + '/commit-preview').json()
    assert workspace['snapshot']['knowledge_refs'] == commit['snapshot']['knowledge_refs']
    assert workspace['has_changes'] is False
    result = client.post(route + '/bind', json={
        'operation_id': 'ordinary-new', 'mode': 'new',
        'expected_control_version': detached.json()['control_version'],
    })
    assert result.status_code == 200, result.text
    assert client.get(branches + '/commit-preview').json()['snapshot']['material_refs'] == commit['snapshot']['material_refs']


def test_restore_and_unbind_reject_unsettled_research_assets(client, services):
    from knowledgeops_agent.persistence.models import (
        ResearchBranch,
        ResearchDelivery,
        ResearchExperiment,
    )

    _, task, base, branch = _start_snapshot_task(client)
    fixed = _save_snapshot(client, branch, 'base', message='基线')
    body = {'operation_id': 'guard', 'expected_control_version': task['control_version']}
    restore = {**body, 'expected_revision_id': task['head']['id'], 'commit_id': fixed['id']}
    with services.sessions.begin() as session:
        session.add(ResearchDelivery(
            id='pending-delivery', branch_id=task['main_branch_id'], source_revision_id=task['head']['id'],
            submit_run_id='fixed-run', content={'title': '尚在收尾'},
        ))
        session.flush()
        session.get(ResearchBranch, task['main_branch_id']).pending_delivery_id = 'pending-delivery'
    blocked = client.post(branch + '/restore', json=restore)
    assert blocked.status_code == 409 and blocked.json()['code'] == 'branch_busy'
    blocked = client.post(base + '/conversation/unbind', json=body)
    assert blocked.status_code == 409 and blocked.json()['code'] == 'task_busy'

    with services.sessions.begin() as session:
        session.get(ResearchBranch, task['main_branch_id']).pending_delivery_id = None
        session.add(ResearchExperiment(
            id='pending-experiment', branch_id=task['main_branch_id'], source_revision_id=task['head']['id'],
            source_control_version=task['control_version'], propose_run_id='fixed-run',
            specification={}, status='running',
        ))
    blocked = client.post(branch + '/restore', json=restore)
    assert blocked.status_code == 409 and blocked.json()['code'] == 'branch_busy'
    with services.sessions.begin() as session:
        session.get(ResearchExperiment, 'pending-experiment').status = 'approved'
    blocked = client.post(branch + '/restore', json=restore)
    assert blocked.status_code == 409 and blocked.json()['code'] == 'branch_busy'
    with services.sessions.begin() as session:
        session.get(ResearchExperiment, 'pending-experiment').status = 'awaiting_approval'
    blocked = client.post(base + '/conversation/unbind', json=body)
    assert blocked.status_code == 409 and blocked.json()['code'] == 'task_busy'


def test_restore_accepts_other_branch_snapshot_only_within_same_task(client, services):
    _, task, base, main = _start_snapshot_task(client)
    initial = _save_snapshot(client, main, 'base', message='基线')
    forked = client.post(base + '/branches', json={
        'operation_id': 'fork', 'source_commit_id': initial['id'], 'name': '独立的验证路径',
    }).json()
    fork = f"{base}/branches/{forked['id']}"
    append_legacy_brief(services, task, {'scope': '使用备用环境'}, branch_id=forked['id'])
    source = _save_snapshot(client, fork, 'branch-work', message='备用环境范围')
    _, _, _, unrelated = _start_snapshot_task(client)
    foreign = _save_snapshot(client, unrelated, 'foreign', message='另一任务')
    body = {'operation_id': 'transfer', 'expected_control_version': task['control_version'],
            'expected_revision_id': task['head']['id']}
    assert client.post(main + '/restore', json={**body, 'commit_id': foreign['id']}).status_code == 404
    result = client.post(main + '/restore', json={**body, 'commit_id': source['id']})
    assert result.status_code == 200, result.text
    restored = result.json()['head']
    assert restored['branch_id'] == task['main_branch_id']
    assert restored['parent_revision_id'] == task['head']['id']
    assert restored['state']['brief']['scope'] == '使用备用环境'
    assert client.get(f"{fork}/commits/{source['id']}").json() == source


def test_reopen_closed_only_with_fresh_control_and_no_revival(client, services):
    from knowledgeops_agent.persistence import models as db

    route, task, base, _ = _start_snapshot_task(client)

    def control(action, version):
        return client.post(base + "/control", json={
            "operation_id": f"{action}-{version}", "action": action, "expected_control_version": version,
        })

    with services.sessions.begin() as session:
        session.add(db.ResearchPermit(id="old", task_id=task["id"], branch_id=task["main_branch_id"],
                                      scope_revision_id=task["head"]["id"], status="active", budgets={}, usage={}))
    run = client.post(route + "/messages", json={"request_key": "run", "content": "继续"}).json()
    stopped = control("cancel", 1).json()
    assert stopped["status"] == "closed"
    stale = control("reopen", 1)
    assert stale.status_code == 409 and stale.json()["code"] == "control_conflict"
    opened = control("reopen", 2)
    assert opened.status_code == 200 and opened.json()["control_version"] == 3
    assert set(opened.json()) == {
        "id", "title", "status", "created_at", "home_conversation_id", "main_branch_id",
        "write_branch_id", "write_branch_name", "viewed_branch_id", "viewed_branch_name",
        "viewed_branch_archived", "write_version", "control_version", "initial_goal", "current_topic", "head",
    }
    assert opened.json()["status"] == "open" and control("reopen", 2).json() == opened.json()
    assert services.jobs.get_run(run["id"])["status"] == "cancelled"
    with services.sessions() as session:
        assert session.get(db.ResearchPermit, "old").status == "revoked"
    for status in ("open", "paused", "completed"):
        with services.sessions.begin() as session:
            session.get(db.ResearchTask, task["id"]).status = status
        refused = control("reopen", 3)
        assert refused.status_code == 409 and refused.json()["code"] == "task_unavailable"


def test_delete_branch_guards_cleanup_and_receipt(client, services):
    from sqlalchemy import select
    from test_knowledge_service import publish_article

    from knowledgeops_agent.persistence import models as db

    source, _, doc = publish_article(services.knowledge, services.sources)
    _, task, base, main = _start_snapshot_task(client)
    fixed = _save_snapshot(client, main, "root")
    branches = base + "/branches"

    def fork(commit, name, mode="none"):
        result = client.post(branches, json={"operation_id": name, "source_commit_id": commit["id"],
                                             "name": name, "conversation_mode": mode})
        assert result.status_code == 201, result.text
        return result.json()

    def remove(branch, code=None, revision=None):
        identity = branch["id"]
        response = client.post(f"{branches}/{identity}/delete", json={
            "operation_id": "remove-" + identity, "expected_revision_id": revision or branch["head"]["id"],
        })
        if code:
            assert response.status_code == 409 and response.json()["code"] == code, response.text
            with services.sessions() as session:
                assert session.get(db.ResearchBranch, identity).head_revision_id == branch["head"]["id"]
        else:
            assert response.status_code == 200, response.text
            assert response.json() == {"id": identity, "task_id": task["id"], "deleted": True}

    remove({"id": task["main_branch_id"], "head": task["head"]}, "main_branch_delete_forbidden")
    for archived in (False, True):
        branch = fork(fixed, f"alt-{archived}", "clean")
        bid = branch["id"]
        url = f"{branches}/{bid}"
        remove(branch, "branch_in_use")
        changed = append_legacy_brief(services, task, {"scope": "扩展范围"}, branch_id=bid)
        commit = _save_snapshot(client, url, "save-" + bid)
        # 提交可自动同步 HANDOFF.md 并推进 head。
        branch["head"] = {"id": commit["revision_id"]}
        switched = client.post(base + "/write-branch", json={
            "operation_id": "return-" + bid, "expected_write_version": changed["write_version"],
            "branch_id": task["main_branch_id"],
        })
        assert switched.status_code == 200, switched.text
        remove(branch, "branch_conflict", "stale")
        child = fork(commit, "child-" + bid)
        remove(branch, "branch_has_children")
        remove(child)
        head = branch["head"]["id"]
        # 模拟历史写入分支仍有未完成的根运行。正常切换入口会提前阻断此状态。
        pending = services.jobs.enqueue(task["home_conversation_id"], "在途任务", request_key=bid)
        with services.sessions.begin() as session:
            row = session.get(db.Run, pending["id"])
            row.input_data = {**row.input_data, "research": {**row.input_data["research"], "branch_id": bid}}
        remove(branch, "branch_busy")
        services.jobs.cancel(pending["id"])
        with services.sessions.begin() as session:
            session.add(db.ResearchPermit(id=bid, task_id=task["id"], branch_id=bid, scope_revision_id=head,
                                          status="revoked", budgets={}, usage={}))
            session.add(db.ResearchExperiment(id=bid, branch_id=bid, source_revision_id=head,
                        source_control_version=1, propose_run_id="run", specification={}, status="running"))
        remove(branch, "branch_busy")
        with services.sessions.begin() as session:
            session.get(db.ResearchExperiment, bid).status = "completed"
            session.add(db.ResearchDelivery(id=bid, branch_id=bid, source_revision_id=head,
                                          submit_run_id="run", content={}, status="finalizing"))
            session.flush()
            session.get(db.ResearchBranch, bid).pending_delivery_id = bid
        remove(branch, "branch_busy")
        with services.sessions.begin() as session:
            session.get(db.ResearchBranch, bid).pending_delivery_id = None
            session.get(db.ResearchDelivery, bid).status = "accepted"
        remove(branch, "branch_has_accepted_delivery")
        with services.sessions.begin() as session:
            session.get(db.ResearchDelivery, bid).status = "superseded"
            session.add(db.ResearchExperiment(id=commit["id"], branch_id=task["main_branch_id"],
                        source_revision_id=task["head"]["id"], reproduced_from=bid,
                        source_control_version=1, propose_run_id="run", specification={}, status="completed"))
        if archived:
            assert client.post(url + "/archive", json={"operation_id": "archive", "expected_revision_id": head}).status_code == 200
        remove(branch)
        remove(branch)
        with services.sessions() as session:
            assert session.get(db.ResearchBranch, bid) is None
            for model in (db.ResearchBranchConversation, db.ResearchRevision, db.ResearchCommit,
                          db.ResearchExperiment, db.ResearchDelivery, db.ResearchPermit):
                assert session.scalar(select(model).where(model.branch_id == bid)) is None
            assert session.get(db.ResearchExperiment, commit["id"]).reproduced_from is None
            assert session.get(db.Conversation, branch["conversation"]["id"]).deletion_state == "active"
            assert session.get(db.Source, source["id"])
        assert services.knowledge.get_document(doc["id"]) == doc


def test_delete_branch_rejects_submitted_and_unsettled_deliveries(client, services):
    """P0-1：非写入分支存在 submitted/finalizing/blocked 未终结交付单（即使 pending_delivery_id 为空）时必须拦截删除。"""
    from knowledgeops_agent.persistence import models as db

    _, task, base, main = _start_snapshot_task(client)
    fixed = _save_snapshot(client, main, "root")
    forked = client.post(base + "/branches", json={
        "operation_id": "fork-delivery", "source_commit_id": fixed["id"], "name": "alt-delivery",
    })
    assert forked.status_code == 201, forked.text
    branch = forked.json()
    bid = branch["id"]
    head = branch["head"]["id"]
    delivery_id = db.new_id()
    with services.sessions.begin() as session:
        session.get(db.ResearchTask, task["id"]).status = "awaiting_acceptance"
        session.get(db.ResearchBranch, bid).pending_delivery_id = None
        session.add(db.ResearchDelivery(
            id=delivery_id, branch_id=bid, source_revision_id=head,
            submit_run_id="run", content={"title": "待验收成果"}, status="submitted",
        ))
    for status in ("submitted", "finalizing", "blocked"):
        with services.sessions.begin() as session:
            session.get(db.ResearchDelivery, delivery_id).status = status
        blocked = client.post(f"{base}/branches/{bid}/delete", json={
            "operation_id": f"del-{status}", "expected_revision_id": head,
        })
        assert blocked.status_code == 409 and blocked.json()["code"] == "branch_busy", blocked.text
        with services.sessions() as session:
            assert session.get(db.ResearchBranch, bid) is not None
            assert session.get(db.ResearchDelivery, delivery_id) is not None


def test_delete_branch_rejects_approved_experiment(client, services):
    """P1-1：非写入分支存在已批准（approved）实验时必须拦截删除，避免 tick() 竞态崩坏。"""
    from knowledgeops_agent.persistence import models as db

    _, task, base, main = _start_snapshot_task(client)
    fixed = _save_snapshot(client, main, "root")
    forked = client.post(base + "/branches", json={
        "operation_id": "fork-approved-exp", "source_commit_id": fixed["id"], "name": "alt-approved",
    })
    assert forked.status_code == 201, forked.text
    branch = forked.json()
    bid = branch["id"]
    head = branch["head"]["id"]
    experiment_id = db.new_id()
    with services.sessions.begin() as session:
        session.add(db.ResearchExperiment(
            id=experiment_id, branch_id=bid, source_revision_id=head,
            source_control_version=task["control_version"], propose_run_id="run",
            specification={}, status="approved",
        ))
    blocked = client.post(f"{base}/branches/{bid}/delete", json={
        "operation_id": "del-approved-exp", "expected_revision_id": head,
    })
    assert blocked.status_code == 409 and blocked.json()["code"] == "branch_busy", blocked.text
    with services.sessions() as session:
        assert session.get(db.ResearchBranch, bid) is not None
        assert session.get(db.ResearchExperiment, experiment_id) is not None


def test_reopen_rejects_unsettled_run_or_experiment(client, services):
    """B3 逆向：已取消任务仍有未收尾运行或实验时，reopen 必须返回 409 task_busy。"""
    from knowledgeops_agent.persistence import models as db

    route, task, base, _ = _start_snapshot_task(client)
    stopped = client.post(base + "/control", json={
        "operation_id": "cancel-before-reopen", "action": "cancel",
        "expected_control_version": task["control_version"],
    })
    assert stopped.status_code == 200 and stopped.json()["status"] == "closed"
    version = stopped.json()["control_version"]

    exp_id = db.new_id()
    with services.sessions.begin() as session:
        session.add(db.ResearchExperiment(
            id=exp_id, branch_id=task["main_branch_id"], source_revision_id=task["head"]["id"],
            source_control_version=version, propose_run_id="run", specification={}, status="running",
        ))
    busy_exp = client.post(base + "/control", json={
        "operation_id": "reopen-busy-exp", "action": "reopen", "expected_control_version": version,
    })
    assert busy_exp.status_code == 409 and busy_exp.json()["code"] == "task_busy", busy_exp.text

    with services.sessions.begin() as session:
        session.get(db.ResearchExperiment, exp_id).status = "completed"
    pending = services.jobs.enqueue(task["home_conversation_id"], "仍在收尾的运行", request_key="reopen-busy-run")
    with services.sessions.begin() as session:
        row = session.get(db.Run, pending["id"])
        row.input_data = {**row.input_data, "research": {"task_id": task["id"], "branch_id": task["main_branch_id"]}}
    busy_run = client.post(base + "/control", json={
        "operation_id": "reopen-busy-run", "action": "reopen", "expected_control_version": version,
    })
    assert busy_run.status_code == 409 and busy_run.json()["code"] == "task_busy", busy_run.text
    services.jobs.cancel(pending["id"])

    reopened = client.post(base + "/control", json={
        "operation_id": "reopen-ok", "action": "reopen", "expected_control_version": version,
    })
    assert reopened.status_code == 200 and reopened.json()["status"] == "open"
