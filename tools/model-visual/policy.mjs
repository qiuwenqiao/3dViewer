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

//////////////////////////////////////////////////////////////////////////
//Desc:  判断轻微差异的批准记录是否覆盖此次回放。
//Params: [IN] review 台账记录
//        [IN] evidence 本次基准及差异摘要
//        [IN] viewer 已校验的主回放 PNG 哈希，缺失时不能套用绑定截图的结论
//Result: 结论、依据与回放均匹配时返回 true
export function acceptedMinor(review, evidence, viewer) {
  return (
    review?.approved === true &&
    review.category === 'minor-rendering' &&
    (review.viewer === undefined || review.viewer === viewer) &&
    typeof review.reason === 'string' &&
    Boolean(review.reason.trim()) &&
    typeof review.reviewer === 'string' &&
    Boolean(review.reviewer.trim()) &&
    same(review.evidence, evidence)
  );
}

//////////////////////////////////////////////////////////////////////////
//Desc:  校验复核台账并按模型和视角索引历史记录。
//Params: [IN] rows 完整台账
//        [IN] previous 不得改写的历史前缀
//Result: 复核索引，记录冲突或缺少必要依据时抛出异常
export function indexReviews(rows, previous = []) {
  if (!same(rows.slice(0, previous.length), previous)) {
    throw new Error('复核历史被删除或改写');
  }
  const index = new Map();
  for (const row of rows) {
    const {evidence: e, category, approved, reason, reviewer, test} = row;
    // 局部视角编号随选区改变。只允许带有相机记录、原生 PNG 和回放 PNG 三个哈希的逐帧结论。
    const localView = e?.engine === ENGINES.INVENTOR &&
      /^(iso|front|right|top)-roi[1-9][0-9]*$/.test(e.view) &&
      [e.reference, e.native, row.viewer].every(hash => typeof hash === 'string' && SHA256_RE.test(hash));
    if (
      !VALID_CATEGORIES.includes(category) ||
      approved !== (category === 'minor-rendering') ||
      typeof reviewer !== 'string' ||
      !reviewer.trim() ||
      typeof reason !== 'string' ||
      !reason.trim() ||
      !SHA256_RE.test(e?.id || '') ||
      (row.viewer !== undefined && (typeof row.viewer !== 'string' || !SHA256_RE.test(row.viewer))) ||
      (!DEFAULT_VIEWS.includes(e.view) && !localView) ||
      !VALID_ENGINES.includes(e.engine)
    ) {
      throw new Error(`复核记录缺少有效结论、依据或证据: ${JSON.stringify(row)}`);
    }
    const key = `${e.id}/${e.view}`;
    if (!index.has(key)) index.set(key, []);
    const history = index.get(key);
    // 旧结论仍按原有证据匹配。只有两条记录都绑定了截图，才允许同一摘要分别复核。
    const last = history.findLast(r => same(r.evidence, e) &&
      (!r.viewer || !row.viewer || r.viewer === row.viewer));
    if (category === 'fixed') {
      if (last?.category !== 'defect' || last.viewer !== row.viewer ||
          !test?.file || typeof test.name !== 'string' || !test.name.trim()) {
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

//////////////////////////////////////////////////////////////////////////
//Desc:  将同一视角的复核结论应用于当前比图结果。
//Params: [IN] frame 当前视角的比图结果与证据
//        [IN] reviewIndex 已校验的复核索引
//Result: 包含复核状态的新记录，截图改变的轻微差异须重新核查
export function decideFrame(frame, reviewIndex) {
  const key = `${frame.id}/${frame.view}`;
  const history = reviewIndex.get(key) ?? [];
  const record = frame.evidence ? history.findLast(row =>
    (row.viewer === undefined || row.viewer === frame.viewer) && same(row.evidence, frame.evidence)) : null;
  const result = {...frame};
  if (record) {
    result.category = record.category;
    result.review = createHash('sha256').update(JSON.stringify(record)).digest('hex');
  }
  if (!['matched', 'pending'].includes(frame.status)) return result;
  if (frame.status === 'pending') {
    if (!record) result.history = history.length ? 'changed' : 'new';
    else if (acceptedMinor(record, frame.evidence, frame.viewer)) result.status = 'reviewed';
    else if (record.category === 'fixed') result.status = 'regressed';
  }
  if (
    history.some(
      row => row.category === 'defect' && !history.some(r =>
        r.category === 'fixed' && r.viewer === row.viewer && same(r.evidence, row.evidence)),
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
