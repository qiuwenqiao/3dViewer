//////////////////////////////////////////////////////////////////////////
//Desc:  管理三维视觉复核台账与缺陷状态机，强制要求每个已确认缺陷在标记 fixed 时关联真实代码回归用例。
import {createHash} from 'node:crypto';
import {existsSync, readFileSync} from 'node:fs';
import {isDeepStrictEqual as same} from 'node:util';
import {DEFAULT_VIEWS, ENGINES} from './formats.mjs';

const SHA256_RE = /^[a-f0-9]{64}$/;
// 旧台账必须保留实际采集版本，复核结论仍按完整证据精确匹配。
const VALID_ENGINES = [...Object.values(ENGINES), 'eDrawings 2025'];
const VALID_CATEGORIES = ['minor-rendering', 'deferred', 'resource', 'defect', 'fixed'];

export function acceptedMinor(review, evidence) {
  return (
    review?.approved === true &&
    review.category === 'minor-rendering' &&
    typeof review.reason === 'string' &&
    Boolean(review.reason.trim()) &&
    typeof review.reviewer === 'string' &&
    Boolean(review.reviewer.trim()) &&
    same(review.evidence, evidence)
  );
}

export function indexReviews(rows, previous = []) {
  if (!same(rows.slice(0, previous.length), previous)) {
    throw new Error('复核历史被删除或改写');
  }
  const index = new Map();
  for (const row of rows) {
    const {evidence: e, category, approved, reason, reviewer, test} = row;
    if (
      !VALID_CATEGORIES.includes(category) ||
      approved !== (category === 'minor-rendering') ||
      typeof reviewer !== 'string' ||
      !reviewer.trim() ||
      typeof reason !== 'string' ||
      !reason.trim() ||
      !SHA256_RE.test(e?.id || '') ||
      !DEFAULT_VIEWS.includes(e.view) ||
      !VALID_ENGINES.includes(e.engine)
    ) {
      throw new Error(`复核记录缺少有效结论、依据或证据: ${JSON.stringify(row)}`);
    }
    const key = `${e.id}/${e.view}`;
    if (!index.has(key)) index.set(key, []);
    const history = index.get(key);
    const last = history.findLast(r => same(r.evidence, e));
    if (category === 'fixed') {
      if (last?.category !== 'defect' || !test?.file || typeof test.name !== 'string' || !test.name.trim()) {
        throw new Error(`修复必须关联原缺陷和确定性代码回归用例: ${key}`);
      }
      if (!existsSync(test.file) || !readFileSync(test.file, 'utf8').includes(test.name)) {
        throw new Error(`复核记录关联的回归用例在仓库中不存在: ${test.file} :: ${test.name}`);
      }
    } else if (last && !(last.category === 'deferred' && category !== 'deferred')) {
      throw new Error(`重复或冲突的复核结论: ${key}`);
    }
    history.push(row);
  }
  return index;
}

export function decideFrame(frame, reviewIndex) {
  const key = `${frame.id}/${frame.view}`;
  const history = reviewIndex.get(key) ?? [];
  const record = frame.evidence ? history.findLast(row => same(row.evidence, frame.evidence)) : null;
  const result = {...frame};
  if (record) {
    result.category = record.category;
    result.review = createHash('sha256').update(JSON.stringify(record)).digest('hex');
  }
  if (!['matched', 'pending'].includes(frame.status)) return result;
  if (frame.status === 'pending') {
    if (!record) result.history = history.length ? 'changed' : 'new';
    else if (acceptedMinor(record, frame.evidence)) result.status = 'reviewed';
    else if (record.category === 'fixed') result.status = 'regressed';
  }
  if (
    history.some(
      row => row.category === 'defect' && !history.some(r => r.category === 'fixed' && same(r.evidence, row.evidence)),
    )
  ) {
    result.status = 'pending';
    result.error = '已确认缺陷尚未登记修复及对应代码回归用例';
  }
  return result;
}

export function summarizeFrames(plan, frames, issues = []) {
  const remaining = new Set();
  for (const [id, views] of plan) {
    for (const v of views) remaining.add(`${id}/${v}`);
  }
  const totals = {
    expected: remaining.size,
    compared: 0,
    matched: 0,
    reviewed: 0,
    pending: 0,
    regressed: 0,
    invalid: 0,
    missing: 0,
  };
  let complete = remaining.size > 0 && issues.length === 0;
  for (const {id, view, status, category, review} of frames) {
    if (status === 'reviewed' && (category !== 'minor-rendering' || !SHA256_RE.test(review || ''))) {
      complete = false;
    }
    if (!remaining.delete(`${id}/${view}`) || !['matched', 'reviewed', 'pending', 'regressed', 'invalid', 'missing'].includes(status)) {
      complete = false;
      continue;
    }
    totals[status]++;
  }
  totals.missing += remaining.size;
  totals.compared = totals.matched + totals.reviewed + totals.pending + totals.regressed;
  totals.verdict = complete && totals.matched + totals.reviewed === totals.expected ? 'passed' : 'blocked';
  return totals;
}
