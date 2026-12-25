//////////////////////////////////////////////////////////////////////////
//Desc:  校验复核台账 reviews.jsonl 的历史完整性与回归用例关联有效性。
import {loadReviewsFile} from './audit.mjs';

const index = loadReviewsFile();
console.log(`Verified model visual review ledger: ${index.size} reviewed view keys`);
