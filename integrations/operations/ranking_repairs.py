"""Evidence checks for individual repairs. No inference or changes to the receipt."""
import hashlib
import re


def repair_result(config, target, line, batch, result, *, reviewed=False):
    """Compare the single persisted answer with the approved and frozen budgets."""
    goal = line['body']['execution_config']
    actual = batch.get('execution_config') or {}
    campaign = batch.get('inference_contract_campaign') or {}
    candidates = campaign.get('candidates') or []
    if len(candidates) != 1:
        return False
    candidate = candidates[0]
    contract = candidate.get('contract') or {}
    artifact = contract.get('artifact') or {}
    context = contract.get('contextBudget') or {}
    mode = candidate.get('mode') or {}
    frozen = candidate.get('execution') or {}
    settings = result.get('execution_settings') or {}
    truncation = result.get('truncation') or {}
    think, budget, window = goal['think'], goal['response_max_tokens'], goal['force_num_ctx']
    profile = goal.get('sampling_profile', 'controlled')
    score = result.get('quality_score')
    return (batch.get('execution_mode') == 'latency' and not batch.get('catalog_completion')
            and batch['prompt_ids'] == line['body']['prompt_ids'] == [result.get('prompt_id')]
            and all(actual.get(k) == v for k, v in goal.items())
            and actual.get('response_max_tokens_source') == 'caller'
            and settings.get('sampling_profile') == (frozen.get('sampling') or {}).get('profile') == profile
            and settings.get('think') is mode.get('think') is think and mode.get('sendThink') is True
            and settings.get('think_mode') == mode.get('name') == ('explicit_thinking' if think else 'final_only')
            and settings.get('rankable_mode') is mode.get('rankable') is True
            and result.get('model') == candidate.get('model') == target['model']
            and result.get('host') == candidate.get('host') == target['host']
            and artifact.get('runtimeFingerprint') == target['runtime']
            and (result.get('model_digest') == settings.get('artifact_digest') == candidate.get('artifactDigest')
                 == artifact.get('digest') == target['digest'])
            and candidate.get('contractFingerprint') and campaign.get('requestFingerprint')
            and settings.get('inference_contract_fingerprint') == candidate['contractFingerprint']
            == (contract.get('snapshot') or {}).get('fingerprint')
            and settings.get('inference_contract_request_fingerprint') == campaign['requestFingerprint']
            and context.get('windowTokens') == frozen.get('num_ctx') == settings.get('num_ctx') == window
            and frozen.get('num_predict_source') == 'caller'
            and (context.get('output') or {}).get('reservedTokens') == frozen.get('num_predict')
            == settings.get('num_predict') == truncation.get('response_limit') == budget
            and result.get('quality_cohort_fingerprint') == batch.get('quality_cohort_fingerprint')
            and result.get('scorer_version') == config['scorer'] and result.get('success') is True
            and not result.get('excluded_from_leaderboard') and not result.get('judge_error')
            and type(score) in (int, float) and 0 <= score <= 10
            and (reviewed or (not result.get('response_truncated') and not truncation.get('response_truncated')))
            and not any(truncation.get(k) for k in ('input_truncated', 'hidden_response_cap', 'thinking_only_response'))
            and isinstance(result.get('response'), str) and bool(result['response'].strip()))


def reviewed_limit(config, target, judge, row, get, api):
    """Accept a reviewed delivery failure for sequencing only. Never change its grade."""
    tag = row.get('tag', '')
    receipt = (config.get('reviewedLimits') or {}).get(tag)
    if not (tag and isinstance(receipt, str) and re.fullmatch('[0-9a-f]{64}', receipt)
            and receipt == row.get('receiptSha256') and row.get('repairFingerprint')
            and row.get('visible') is True and row.get('count') == 1
            and row.get('graded') == row.get('covered') and row.get('budgetOnly') == 0
            and row.get('judgeKey') == judge.get('key') and row.get('strict') is False
            and all(re.fullmatch('[0-9a-f]{24}', str(row.get(k))) for k in ('resultId', 'batch'))):
        return False
    batch = get(api + 'batch/' + row['batch'] + '?include_all_results=true')
    result = get(api + 'results/' + row['resultId'])
    cfg = config['execution'][target['mode']]
    intent = dict(body=dict(execution_config=cfg, prompt_ids=row['prompts']))
    records = batch.get('results') or []
    actual = batch.get('judge_config') or {}
    limit = result.get('truncation') or {}
    method = result.get('scoring_method')
    return (batch.get('_id') == result.get('batch_id') == row['batch']
            and batch.get('status') == batch.get('judge_status') == 'completed'
            and batch.get('authority_state') == 'authoritative' and not batch.get('active_slot')
            and batch.get('failed') == batch.get('judge_failed') == 0
            and batch.get('control_caller') == config['actor']
            and 'rank-' + tag.rsplit('-', 1)[-1] in (batch.get('tags') or [])
            and len(records) == 1 and records[0].get('id') == result.get('_id') == row['resultId']
            and row['methods'] == [method] and method in ('decomposed', 'reference', 'llm_judge', 'quick', 'deterministic')
            and not (actual.get('multi_judge') or {}).get('enabled') and actual.get('voting_count', 1) == 1
            and actual.get('execution_contract') == judge['contract']
            and all(actual.get(k) == v for k, v in judge['settings'].items())
            and not result.get('infra_error') and result.get('human_score') is None
            and (result.get('attention_check') or {}).get('passed') is not False
            and (method != 'decomposed' or (result.get('attention_check') or {}).get('passed') is True)
            and limit.get('response_truncated') is True and limit.get('done_reason') == 'length'
            and limit.get('truncation_invalidates_score') is False and limit.get('input_truncated') is False
            and limit.get('hidden_response_cap') is False and not limit.get('judge_truncated')
            and not limit.get('input_to_judge_truncated') and not limit.get('thinking_budget_exhausted')
            and limit.get('response_tokens') == row['budget'] == cfg['response_max_tokens']
            and row['context'] == cfg['force_num_ctx'] and row['timeout'] == cfg['per_test_timeout_ms']
            and result.get('prompt_fingerprint') == row['promptFingerprint']
            and result.get('quality_cohort_fingerprint') == row['cohort']
            and (result.get('execution_settings') or {}).get('inference_contract_fingerprint') == row['contract']
            and repair_result(config, target, intent, batch, result, reviewed=True)
            and hashlib.sha256(result['response'].encode()).hexdigest() == row['responseSha256'])
