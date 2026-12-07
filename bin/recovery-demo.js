import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExchangeDesk } from '../desk/clinic.js';
import { hash, newIdentity } from '../exchange/wire.js';

const DAY = 24 * 60 * 60 * 1000;

// 灾后有范围限制的对账补送演示：
// 1) r-lost   旧备份缺少正文与后续版本，现行授权有效   -> 经证据、补领、恢复寄送续回
// 2) r-intact 备份中完好的报告                         -> 证据标记完好，不进入补领、不成为新收件
// 3) r-denied 有旧正式回执但实验室现行授权撤回         -> 明确拒绝恢复并保留原事实
function run(directory) {
  const identities = { lab: newIdentity('demo-lab'), hospital: newIdentity('demo-hospital') };
  let clock = 1_800_000_000_000;
  const dbPath = (name) => join(directory, name + '.sqlite');
  const open = (name) => new ExchangeDesk(dbPath(name), identities[name], { clock: () => clock });
  const snapshot = (name) => {
    for (const suffix of ['', '-wal', '-shm']) {
      if (existsSync(dbPath(name) + suffix)) {
        copyFileSync(dbPath(name) + suffix, join(directory, name + '.snap' + suffix));
      }
    }
  };

  const lab = open('lab');
  let hospital = open('hospital');
  lab.connect(hospital.card());
  hospital.connect(lab.card());

  const permit = (idValue, referral, subject, allowance = 20) => {
    const common = {
      id: idValue, referral, subject, purpose: 'consultation',
      starts: clock - DAY, ends: clock + 30 * DAY, allowance,
    };
    lab.grant({ ...common, direction: 'out', peer: 'demo-hospital' });
    hospital.grant({ ...common, direction: 'in', peer: 'demo-lab' });
  };
  permit('g-lost', 'ref-lost', 'case-lost');
  permit('g-intact', 'ref-intact', 'case-intact');
  permit('g-denied', 'ref-denied', 'case-denied', 5);

  const cases = [
    ['r-lost', 'ref-lost', 'case-lost', 'g-lost', 3],
    ['r-intact', 'ref-intact', 'case-intact', 'g-intact', 1],
    ['r-denied', 'ref-denied', 'case-denied', 'g-denied', 1],
  ];
  const originalMessages = {};
  for (const [report, referral, subject, grantId, count] of cases) {
    for (let v = 0; v < count; v++) {
      lab.issue({
        report, referral, subject, expectedVersion: v,
        content: { kind: 'synthetic-lab-summary', summary: `${report}-v${v + 1}` },
      });
    }
    originalMessages[report] = [];
    for (let v = 1; v <= count; v++) {
      const prepared = lab.prepare({ grantId, report, version: v, ttlMs: 7 * DAY });
      const offered = lab.offer({ message: prepared.message });
      const receipt = hospital.receive(offered.packet);
      assert.equal(receipt.outcome, 'APPLIED');
      lab.acknowledge(receipt.receipt);
      originalMessages[report].push(prepared.message);
      clock += 1000;
    }
  }

  // 医院账本备份，再从更旧的状态恢复：r-lost 全部缺失，其余保持
  hospital.close();
  snapshot('hospital');
  hospital = open('hospital');
  hospital.db.run('DELETE FROM received_reports WHERE report=?', 'r-lost');
  hospital.db.run('DELETE FROM received_reports WHERE report=?', 'r-denied');
  assert.throws(() => hospital.report({ peer: 'demo-lab', report: 'r-lost' }), { code: 'UNKNOWN_REPORT' });

  const result = { recovered: [], intact: [], denied: [], continuity: {} };

  // ---- r-lost：完整恢复，含缺前序修订的暂存与重审 ----
  const lostOpen = hospital.recoveryOpen({ peer: 'demo-lab', referral: 'ref-lost', subject: 'case-lost' });
  const lostPlan = hospital.recoveryApplyEvidence(lab.recoveryAnswer(lostOpen.request).evidence);
  assert.deepEqual(lostPlan.missing.map((m) => m.version), [1, 2, 3]);
  const lostClaim = hospital.recoveryClaim({
    requestId: lostOpen.requestId, grantId: 'g-lost',
    items: lostPlan.missing.map((m) => ({ report: m.report, version: m.version })),
  });
  const lostProcessed = lab.recoveryProcess(lostClaim.claim);
  hospital.recoveryClaimResult(lostProcessed.result);
  const lostShipments = lab.recoveryList({ requestId: lostOpen.requestId }).shipments;
  const at = (version) => lostShipments.find((s) => s.version === version).message;

  const deferred = hospital.recoveryReceive(lab.recoveryOffer({ message: at(2) }).packet);
  assert.equal(deferred.receipt.body.reason, 'PREDECESSOR_MISSING');
  lab.recoveryAcknowledge(deferred.receipt);
  const first = hospital.recoveryReceive(lab.recoveryOffer({ message: at(1) }).packet);
  assert.equal(first.receipt.body.outcome, 'APPLIED');
  lab.recoveryAcknowledge(first.receipt);
  const retried = hospital.recoveryRetry({ message: at(2) });
  assert.equal(retried.receipt.body.outcome, 'APPLIED');
  lab.recoveryAcknowledge(retried.receipt);
  const third = hospital.recoveryReceive(lab.recoveryOffer({ message: at(3) }).packet);
  assert.equal(third.receipt.body.outcome, 'APPLIED');
  lab.recoveryAcknowledge(third.receipt);

  const restored = hospital.report({ peer: 'demo-lab', report: 'r-lost' });
  assert.equal(restored.version, 3);
  for (const v of [1, 2, 3]) {
    const local = hospital.report({ peer: 'demo-lab', report: 'r-lost', version: v });
    assert.equal(local.digest, hash(lab.reports.source('r-lost', v)));
    result.recovered.push({ version: v, sourceMessage: local.sourceMessage });
  }
  const detail = hospital.recoveryDetail({ message: at(1) });
  assert.equal(detail.provenance.originalMessage, originalMessages['r-lost'][0]);
  assert.equal(detail.provenance.originalReceipt.body.message, originalMessages['r-lost'][0]);
  result.continuity.chainRestored = true;
  result.continuity.originalAndRecoveryReceipts = {
    originalMessage: detail.provenance.originalMessage,
    recoveryMessage: detail.message,
  };

  // ---- r-intact：证据标记完好，无缺失、无恢复件，原收件不变 ----
  const intactOpen = hospital.recoveryOpen({ peer: 'demo-lab', referral: 'ref-intact', subject: 'case-intact' });
  const intactPlan = hospital.recoveryApplyEvidence(lab.recoveryAnswer(intactOpen.request).evidence);
  assert.equal(intactPlan.missing.length, 0);
  assert.equal(intactPlan.intact.length, 1);
  assert.throws(() => hospital.recoveryClaim({
    requestId: intactOpen.requestId, grantId: 'g-intact',
    items: [{ report: 'r-intact', version: 1 }],
  }), { code: 'RECOVERY_SCOPE' });
  const intact = hospital.report({ peer: 'demo-lab', report: 'r-intact' });
  assert.equal(intact.sourceMessage, originalMessages['r-intact'][0]);
  result.intact.push({ report: 'r-intact', sourceMessage: intact.sourceMessage });

  // ---- r-denied：旧回执可证递送，但现行发送授权撤回 -> 拒绝并保留事实 ----
  const deniedOpen = hospital.recoveryOpen({ peer: 'demo-lab', referral: 'ref-denied', subject: 'case-denied' });
  const deniedPlan = hospital.recoveryApplyEvidence(lab.recoveryAnswer(deniedOpen.request).evidence);
  assert.equal(deniedPlan.missing.length, 1);
  lab.withdraw({ id: 'g-denied', direction: 'out', reason: '灾后授权不再延续' });
  const deniedClaim = hospital.recoveryClaim({
    requestId: deniedOpen.requestId, grantId: 'g-denied',
    items: deniedPlan.missing.map((m) => ({ report: m.report, version: m.version })),
  });
  const deniedProcessed = lab.recoveryProcess(deniedClaim.claim);
  hospital.recoveryClaimResult(deniedProcessed.result);
  const deniedEntry = deniedProcessed.result.body.items[0];
  assert.equal(deniedEntry.shipped, false);
  assert.equal(deniedEntry.reason, 'GRANT_WITHDRAWN');
  assert.throws(() => hospital.report({ peer: 'demo-lab', report: 'r-denied' }), { code: 'UNKNOWN_REPORT' });
  const deniedItem = hospital.recoveryItems({ requestId: deniedOpen.requestId }).items[0];
  result.denied.push({
    report: 'r-denied',
    state: deniedItem.state,
    reason: deniedItem.reason,
    originalOutcome: deniedItem.originalOutcome,
    originalMessage: deniedItem.originalMessage,
  });

  // 重开账本后凭据仍可查，两端完整性核验通过
  hospital.close();
  hospital = open('hospital');
  result.hospitalVerify = hospital.verify();
  result.labVerify = lab.verify();
  lab.close();
  hospital.close();
  return result;
}

const directory = mkdtempSync(join(tmpdir(), 'clinical-recovery-demo-'));
try {
  console.log(JSON.stringify(run(directory), null, 2));
} finally {
  rmSync(directory, { force: true, recursive: true });
}
