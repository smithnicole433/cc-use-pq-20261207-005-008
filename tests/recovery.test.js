import assert from 'node:assert/strict';
import test from 'node:test';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ExchangeDesk } from '../desk/clinic.js';
import { hash, newIdentity, recoveryProtocols, signDocument } from '../exchange/wire.js';
import { NOW, pair } from './fixture.js';

const DAY = 24 * 60 * 60 * 1000;

function envWith(t) {
  const env = pair(t);
  env.connect = () => {
    env.lab.connect(env.hospital.card());
    env.hospital.connect(env.lab.card());
  };
  // 两端一致编号的双向许可
  env.permits = (overrides = {}) => {
    const common = {
      id: 'p-recovery',
      referral: 'ref-lost',
      subject: 'case-lost',
      purpose: 'consultation',
      starts: env.now() - DAY,
      ends: env.now() + 30 * DAY,
      allowance: 30,
      ...overrides,
    };
    env.lab.grant({ ...common, direction: 'out', peer: 'hospital' });
    env.hospital.grant({ ...common, direction: 'in', peer: 'lab' });
  };
  env.issueVersions = (report, referral, subject, count, prefix = '合成版本') => {
    for (let v = 0; v < count; v++) {
      env.lab.issue({
        report, referral, subject, expectedVersion: v,
        content: { kind: 'synthetic-lab-summary', summary: `${prefix}-${v + 1}` },
      });
    }
  };
  env.deliver = (report, count, grantId = 'p-recovery') => {
    const messages = [];
    for (let v = 1; v <= count; v++) {
      const prepared = env.lab.prepare({ grantId, report, version: v, ttlMs: 7 * DAY });
      const offered = env.lab.offer({ message: prepared.message });
      const receipt = env.hospital.receive(offered.packet);
      assert.equal(receipt.outcome, 'APPLIED');
      env.lab.acknowledge(receipt.receipt);
      messages.push(prepared.message);
      env.advance(1000);
    }
    return messages;
  };
  // 医院侧发起并完成对账，返回 requestId 与证据计划
  env.evidenceFor = (referral, subject) => {
    const opened = env.hospital.recoveryOpen({ peer: 'lab', referral, subject });
    const answered = env.lab.recoveryAnswer(opened.request);
    const plan = env.hospital.recoveryApplyEvidence(answered.evidence);
    return { requestId: opened.requestId, plan };
  };
  return env;
}

test('灾后对账补送：缺失版本经证据、补领、恢复寄送后按原摘要续回，缺前序修订不会虚假连续', (t) => {
  const env = envWith(t);
  env.connect();
  env.permits();
  env.issueVersions('r-lost', 'ref-lost', 'case-lost', 3);
  const originals = env.deliver('r-lost', 3);
  const sourceDigests = [1, 2, 3].map((v) => hash(env.lab.reports.source('r-lost', v)));

  // 灾难：医院丢失 r-lost 全部正式收件
  env.hospital.db.run('DELETE FROM received_reports WHERE report=?', 'r-lost');
  assert.throws(() => env.hospital.report({ peer: 'lab', report: 'r-lost' }), { code: 'UNKNOWN_REPORT' });

  const { requestId, plan } = env.evidenceFor('ref-lost', 'case-lost');
  assert.deepEqual(plan.missing.map((m) => m.version), [1, 2, 3]);
  assert.equal(plan.intact.length, 0);
  assert.equal(plan.notDelivered.length, 0);

  const claim = env.hospital.recoveryClaim({
    requestId, grantId: 'p-recovery',
    items: plan.missing.map((m) => ({ report: m.report, version: m.version })),
  });
  const processed = env.lab.recoveryProcess(claim.claim);
  env.hospital.recoveryClaimResult(processed.result);
  assert.equal(processed.packets.length, 3);
  const shipments = env.lab.recoveryList({ requestId }).shipments;
  const at = (version) => shipments.find((s) => s.version === version).message;

  // 先到的 v2 缺前序：DEFERRED 保留密文，绝不跳级应用
  const v2 = env.hospital.recoveryReceive(env.lab.recoveryOffer({ message: at(2) }).packet);
  assert.equal(v2.state, 'DEFERRED');
  assert.equal(v2.receipt.body.reason, 'PREDECESSOR_MISSING');
  assert.throws(() => env.hospital.report({ peer: 'lab', report: 'r-lost' }), { code: 'UNKNOWN_REPORT' });
  env.lab.recoveryAcknowledge(v2.receipt);

  // 续回 v1
  const v1 = env.hospital.recoveryReceive(env.lab.recoveryOffer({ message: at(1) }).packet);
  assert.equal(v1.receipt.body.outcome, 'APPLIED');
  env.lab.recoveryAcknowledge(v1.receipt);

  // 重审 v2 后再收 v3
  const v2Retry = env.hospital.recoveryRetry({ message: at(2) });
  assert.equal(v2Retry.receipt.body.outcome, 'APPLIED');
  env.lab.recoveryAcknowledge(v2Retry.receipt);
  const v3 = env.hospital.recoveryReceive(env.lab.recoveryOffer({ message: at(3) }).packet);
  assert.equal(v3.receipt.body.outcome, 'APPLIED');
  env.lab.recoveryAcknowledge(v3.receipt);

  // 恢复后的当前版本、逐版本摘要与实验室原件一致，且来源是恢复送件
  const restored = env.hospital.report({ peer: 'lab', report: 'r-lost' });
  assert.equal(restored.version, 3);
  assert.equal(restored.sourceMessage, at(3));
  for (const v of [1, 2, 3]) {
    assert.equal(env.hospital.report({ peer: 'lab', report: 'r-lost', version: v }).digest, sourceDigests[v - 1]);
  }

  // 可核对同一原件与原签回执，同时保留本次补领凭据
  const detail = env.hospital.recoveryDetail({ message: at(1) });
  assert.equal(detail.provenance.originalMessage, originals[0]);
  assert.equal(detail.provenance.originalPacketHash, env.lab.outgoingDetail({ message: originals[0] }).packetHash);
  assert.equal(detail.provenance.originalReceipt.body.message, originals[0]);
  assert.equal(detail.receipt.body.message, at(1));
  assert.equal(detail.state, 'DELIVERED');

  // 两端完整性核验通过，恢复表纳入审计
  const hospitalVerify = env.hospital.verify();
  const labVerify = env.lab.verify();
  assert.equal(hospitalVerify.recovery.shipments, 3);
  assert.equal(labVerify.recovery.shipments, 3);
  assert.equal(hospitalVerify.receivedVersions, 3);
});

test('完好报告既不能进入补领声明，被实验室补送时也不会成为新的临床收件', (t) => {
  const env = envWith(t);
  env.connect();
  env.permits({ allowance: 30 });
  // 同一转诊下：r-lost 灾后缺失，r-intact 保持完好
  env.issueVersions('r-lost', 'ref-lost', 'case-lost', 1);
  env.issueVersions('r-intact', 'ref-lost', 'case-lost', 1);
  env.deliver('r-lost', 1);
  env.deliver('r-intact', 1);
  const before = env.hospital.report({ peer: 'lab', report: 'r-intact' });
  const beforeReceivedAt = before.receivedAt;

  env.hospital.db.run('DELETE FROM received_reports WHERE report=?', 'r-lost');
  const { requestId, plan } = env.evidenceFor('ref-lost', 'case-lost');
  assert.deepEqual(plan.missing.map((m) => m.report), ['r-lost']);
  assert.deepEqual(plan.intact.map((i) => i.report), ['r-intact']);

  // 医院侧拒绝把完好条目放入补领
  assert.throws(() => env.hospital.recoveryClaim({
    requestId, grantId: 'p-recovery',
    items: [{ report: 'r-intact', version: 1 }],
  }), { code: 'RECOVERY_SCOPE' });

  // 合法补领会话只含缺失的 r-lost
  const claim = env.hospital.recoveryClaim({
    requestId, grantId: 'p-recovery',
    items: plan.missing.map((m) => ({ report: m.report, version: m.version })),
  });
  env.lab.recoveryProcess(claim.claim);

  // 另构造一份夹带完好条目的补领声明，实验室据旧回执补送，但医院恢复闸门拒绝
  const forced = signForcedClaim(env, requestId, 'p-recovery', [{ report: 'r-intact', version: 1 }]);
  const processed = env.lab.recoveryProcess(forced);
  assert.equal(processed.result.body.items[0].shipped, true);
  const forcedShipment = env.lab.recoveryList({ requestId }).shipments
    .find((s) => s.report === 'r-intact');
  const decision = env.hospital.recoveryReceive(
    env.lab.recoveryOffer({ message: forcedShipment.message }).packet);
  assert.equal(decision.receipt.body.outcome, 'REJECTED');
  assert.equal(decision.receipt.body.reason, 'RECOVERY_SCOPE');
  assert.equal(decision.state, 'REJECTED');

  // 原临床收件完全未被改写
  const after = env.hospital.report({ peer: 'lab', report: 'r-intact' });
  assert.equal(after.digest, before.digest);
  assert.equal(after.receivedAt, beforeReceivedAt);
  assert.equal(after.sourceMessage, before.sourceMessage);
});

function signForcedClaim(env, requestId, grantId, items) {
  const session = env.hospital.recoveryItems({ requestId });
  const detailed = items.map(({ report, version }) => {
    const row = session.items.find((i) => i.report === report && i.version === version);
    return {
      report, version,
      originalMessage: row.originalMessage,
      originalPacketHash: row.originalPacketHash,
    };
  });
  const grant = env.hospital.grants().find((g) => g.id === grantId && g.direction === 'in');
  const sessionRow = env.hospital.db.one('SELECT * FROM recovery_sessions WHERE request_id=?', requestId);
  return signDocument(recoveryProtocols.claim, {
    from: 'hospital', to: 'lab', requestId, grantId, purpose: grant.purpose,
    referral: sessionRow.referral, subject: sessionRow.subject, time: env.now(), items: detailed,
  }, env.hospital.identity);
}

test('有旧回执但现行发送授权不足：实验室明确拒绝恢复并保留原递送事实', (t) => {
  const env = envWith(t);
  env.connect();
  env.permits({ allowance: 6 });
  env.issueVersions('r-blocked', 'ref-blocked', 'case-blocked', 1);
  env.lab.grant({
    id: 'p-blocked', direction: 'out', peer: 'hospital', referral: 'ref-blocked', subject: 'case-blocked',
    purpose: 'consultation', starts: env.now() - DAY, ends: env.now() + 30 * DAY, allowance: 5,
  });
  env.hospital.grant({
    id: 'p-blocked', direction: 'in', peer: 'lab', referral: 'ref-blocked', subject: 'case-blocked',
    purpose: 'consultation', starts: env.now() - DAY, ends: env.now() + 30 * DAY, allowance: 5,
  });
  env.deliver('r-blocked', 1, 'p-blocked');
  env.hospital.db.run('DELETE FROM received_reports WHERE report=?', 'r-blocked');

  const { requestId, plan } = env.evidenceFor('ref-blocked', 'case-blocked');
  assert.equal(plan.missing.length, 1);

  // 实验室侧撤回发送许可：旧回执仍在，但当下授权不足
  env.lab.withdraw({ id: 'p-blocked', direction: 'out', reason: '灾后授权暂停' });
  const claim = env.hospital.recoveryClaim({
    requestId, grantId: 'p-blocked',
    items: plan.missing.map((m) => ({ report: m.report, version: m.version })),
  });
  const processed = env.lab.recoveryProcess(claim.claim);
  const entry = processed.result.body.items[0];
  assert.equal(entry.shipped, false);
  assert.equal(entry.reason, 'GRANT_WITHDRAWN');

  // 医院登记拒绝结果，条目终态为 REJECTED 且原事实保留
  env.hospital.recoveryClaimResult(processed.result);
  const items = env.hospital.recoveryItems({ requestId }).items;
  assert.equal(items[0].state, 'REJECTED');
  assert.equal(items[0].reason, 'GRANT_WITHDRAWN');
  assert.equal(items[0].originalOutcome, 'APPLIED');
  assert.ok(items[0].originalPacketHash);
  // 没有产生任何恢复送件，报告仍缺失
  assert.equal(env.lab.recoveryList({ requestId }).shipments.length, 0);
  assert.throws(() => env.hospital.report({ peer: 'lab', report: 'r-blocked' }), { code: 'UNKNOWN_REPORT' });
  // 原正式递送回执依旧可查
  assert.equal(env.hospital.incoming({ peer: 'lab' }).length >= 1, true);
});

test('对账证据严格限定在所请求转诊内，不暴露其他病例的任何条目', (t) => {
  const env = envWith(t);
  env.connect();
  env.permits();
  env.issueVersions('r-lost', 'ref-lost', 'case-lost', 1);
  env.deliver('r-lost', 1);
  env.issueVersions('r-other', 'ref-other', 'case-other', 1);
  env.lab.grant({
    id: 'p-other', direction: 'out', peer: 'hospital', referral: 'ref-other', subject: 'case-other',
    purpose: 'consultation', starts: env.now() - DAY, ends: env.now() + 30 * DAY, allowance: 5,
  });
  env.hospital.grant({
    id: 'p-other', direction: 'in', peer: 'lab', referral: 'ref-other', subject: 'case-other',
    purpose: 'consultation', starts: env.now() - DAY, ends: env.now() + 30 * DAY, allowance: 5,
  });
  env.deliver('r-other', 1, 'p-other');

  const opened = env.hospital.recoveryOpen({ peer: 'lab', referral: 'ref-lost', subject: 'case-lost' });
  const answered = env.lab.recoveryAnswer(opened.request);
  const reports = answered.evidence.body.items.map((i) => i.report);
  assert.deepEqual(reports, ['r-lost']);
  assert.ok(!JSON.stringify(answered.evidence).includes('r-other'));
  assert.ok(!JSON.stringify(answered.evidence).includes('case-other'));

  // 对未参与本次恢复的转诊发起对账不会得到另一病例
  const other = env.hospital.recoveryOpen({ peer: 'lab', referral: 'ref-other', subject: 'case-other' });
  const otherAnswer = env.lab.recoveryAnswer(other.request);
  assert.deepEqual(otherAnswer.evidence.body.items.map((i) => i.report), ['r-other']);
  assert.ok(!JSON.stringify(otherAnswer.evidence).includes('r-lost'));
});

test('恢复处理期间不相关病例的正常收发与既有完好数据继续可用', (t) => {
  const env = envWith(t);
  env.connect();
  env.permits();
  env.issueVersions('r-lost', 'ref-lost', 'case-lost', 2);
  env.deliver('r-lost', 2);
  env.hospital.db.run('DELETE FROM received_reports WHERE report=?', 'r-lost');

  // 建立一个处于恢复流程中的会话（暂存一件缺前序的恢复件）
  const { requestId, plan } = env.evidenceFor('ref-lost', 'case-lost');
  const claim = env.hospital.recoveryClaim({
    requestId, grantId: 'p-recovery',
    items: plan.missing.map((m) => ({ report: m.report, version: m.version })),
  });
  const processed = env.lab.recoveryProcess(claim.claim);
  env.hospital.recoveryClaimResult(processed.result);
  const shipmentAt = (version) => env.lab.recoveryList({ requestId }).shipments
    .find((s) => s.version === version).message;
  const held = env.hospital.recoveryReceive(
    env.lab.recoveryOffer({ message: shipmentAt(2) }).packet);
  assert.equal(held.state, 'DEFERRED');

  // 与此同时，一条全新的不相关病例走正常流程
  env.lab.grant({
    id: 'p-live', direction: 'out', peer: 'hospital', referral: 'ref-live', subject: 'case-live',
    purpose: 'continuity', starts: env.now() - DAY, ends: env.now() + 30 * DAY, allowance: 5,
  });
  env.hospital.grant({
    id: 'p-live', direction: 'in', peer: 'lab', referral: 'ref-live', subject: 'case-live',
    purpose: 'continuity', starts: env.now() - DAY, ends: env.now() + 30 * DAY, allowance: 5,
  });
  env.lab.issue({
    report: 'r-live', referral: 'ref-live', subject: 'case-live', expectedVersion: 0,
    content: { kind: 'synthetic-lab-summary', summary: '灾后在线新病例' },
  });
  const livePrep = env.lab.prepare({ grantId: 'p-live', report: 'r-live', version: 1, ttlMs: 7 * DAY });
  const liveReceipt = env.hospital.receive(env.lab.offer({ message: livePrep.message }).packet);
  assert.equal(liveReceipt.outcome, 'APPLIED');
  env.lab.acknowledge(liveReceipt.receipt);
  assert.equal(env.hospital.report({ peer: 'lab', report: 'r-live' }).version, 1);

  // 暂存恢复件仍可重审并完成
  env.hospital.recoveryReceive(env.lab.recoveryOffer({ message: shipmentAt(1) }).packet);
  const retried = env.hospital.recoveryRetry({ message: held.message });
  assert.equal(retried.receipt.body.outcome, 'APPLIED');
  assert.equal(env.hospital.report({ peer: 'lab', report: 'r-lost' }).version, 2);
});

test('恢复送件重放返回同一回执，终局不可被另一结果覆盖', (t) => {
  const env = envWith(t);
  env.connect();
  env.permits();
  env.issueVersions('r-lost', 'ref-lost', 'case-lost', 1);
  env.deliver('r-lost', 1);
  env.hospital.db.run('DELETE FROM received_reports WHERE report=?', 'r-lost');
  const { requestId, plan } = env.evidenceFor('ref-lost', 'case-lost');
  const claim = env.hospital.recoveryClaim({
    requestId, grantId: 'p-recovery',
    items: plan.missing.map((m) => ({ report: m.report, version: m.version })),
  });
  env.lab.recoveryProcess(claim.claim);
  const message = env.lab.recoveryList({ requestId }).shipments[0].message;
  const packet = env.lab.recoveryOffer({ message }).packet;

  const first = env.hospital.recoveryReceive(packet);
  assert.equal(first.receipt.body.outcome, 'APPLIED');
  const replay = env.hospital.recoveryReceive(packet);
  assert.deepEqual(replay.receipt, first.receipt);
  env.lab.recoveryAcknowledge(first.receipt);
  // 实验室侧重复登记回执幂等
  assert.deepEqual(env.lab.recoveryAcknowledge(first.receipt), env.lab.recoveryAcknowledge(first.receipt));
});

test('伪造或来源不符的恢复凭据在签名与证据核验处被拒绝', (t) => {
  const env = envWith(t);
  env.connect();
  env.permits();
  env.issueVersions('r-lost', 'ref-lost', 'case-lost', 1);
  env.deliver('r-lost', 1);
  env.hospital.db.run('DELETE FROM received_reports WHERE report=?', 'r-lost');
  const { requestId, plan } = env.evidenceFor('ref-lost', 'case-lost');

  // 用陌生机构密钥签名的补领声明
  const stranger = newIdentity('intruder');
  const forged = signDocument(recoveryProtocols.claim, {
    from: 'intruder', to: 'lab', requestId, grantId: 'p-recovery', purpose: 'consultation',
    referral: 'ref-lost', subject: 'case-lost', time: env.now(),
    items: [{
      report: 'r-lost', version: 1,
      originalMessage: plan.missing[0].originalMessage,
      originalPacketHash: plan.missing[0].originalPacketHash,
    }],
  }, stranger);
  assert.throws(() => env.lab.recoveryProcess(forged), { code: 'UNKNOWN_PEER' });

  // 医院自己签名但篡改原送件摘要
  const tampered = signDocument(recoveryProtocols.claim, {
    from: 'hospital', to: 'lab', requestId, grantId: 'p-recovery', purpose: 'consultation',
    referral: 'ref-lost', subject: 'case-lost', time: env.now(),
    items: [{
      report: 'r-lost', version: 1,
      originalMessage: plan.missing[0].originalMessage,
      originalPacketHash: 'a'.repeat(64),
    }],
  }, env.hospital.identity);
  const processed = env.lab.recoveryProcess(tampered);
  assert.equal(processed.result.body.items[0].reason, 'EVIDENCE_MISMATCH');
  assert.equal(processed.packets.length, 0);
});

test('恢复密封件与正常密封件入口彼此隔离，恢复送件到期独立清理', (t) => {
  const env = envWith(t);
  env.connect();
  env.permits();
  env.issueVersions('r-lost', 'ref-lost', 'case-lost', 1);
  env.deliver('r-lost', 1);
  env.hospital.db.run('DELETE FROM received_reports WHERE report=?', 'r-lost');
  const { requestId, plan } = env.evidenceFor('ref-lost', 'case-lost');
  const claim = env.hospital.recoveryClaim({
    requestId, grantId: 'p-recovery',
    items: plan.missing.map((m) => ({ report: m.report, version: m.version })),
  });
  const processed = env.lab.recoveryProcess(claim.claim);
  const message = processed.packets[0].message;
  const packet = env.lab.recoveryOffer({ message }).packet;

  // 恢复件不能走普通收件入口（payload 多出 recovery 字段）
  assert.throws(() => env.hospital.receive(packet), { code: 'FORMAT' });
  // 普通在途表不含恢复送件
  assert.equal(env.lab.outgoing().some((o) => o.message === message), false);
  assert.equal(env.lab.recoveryList({ requestId }).shipments.length, 1);

  // 正常到期清理不会误判恢复件；恢复件由独立的恢复到期处理
  const fresh = env.lab.recoveryList({ requestId }).shipments[0];
  assert.ok(fresh.expires > env.now());
  // 用极短有效期重新准备一个恢复件并令其到期
  env.advance(8 * DAY);
  const swept = env.lab.expire({ peer: 'hospital' });
  assert.ok(swept.recoveryStopped.includes(message));
  const after = env.lab.recoveryList({ requestId }).shipments[0];
  assert.equal(after.state, 'STOPPED');
  assert.equal(after.stopReason, 'EXPIRED');
  // 到期后不再返回密文
  assert.equal(env.lab.recoveryOffer({ message }).packet, undefined);
});

test('基于真实数据库备份与恢复：缺失、完好、无现行授权三类结果均可查', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'recovery-backup-'));
  const identities = { lab: newIdentity('lab-bk'), hospital: newIdentity('hospital-bk') };
  let clock = NOW;
  const path = (name) => join(directory, name + '.sqlite');
  const open = (name) => new ExchangeDesk(path(name), identities[name], { clock: () => clock });
  const snapshot = (name) => {
    for (const suffix of ['', '-wal', '-shm']) {
      if (existsSync(path(name) + suffix)) {
        copyFileSync(path(name) + suffix, join(directory, name + '.snap' + suffix));
      }
    }
  };
  const restore = (name) => {
    for (const suffix of ['', '-wal', '-shm']) {
      const snap = join(directory, name + '.snap' + suffix);
      if (existsSync(snap)) copyFileSync(snap, path(name) + suffix);
    }
  };
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const lab = open('lab');
  let hospital = open('hospital');
  lab.connect(hospital.card());
  hospital.connect(lab.card());
  const permit = (idValue, referral, subject, allowance = 20) => {
    const common = {
      id: idValue, referral, subject, purpose: 'consultation',
      starts: clock - DAY, ends: clock + 30 * DAY, allowance,
    };
    lab.grant({ ...common, direction: 'out', peer: 'hospital-bk' });
    hospital.grant({ ...common, direction: 'in', peer: 'lab-bk' });
  };
  permit('g-lost', 'ref-lost', 'case-lost');
  permit('g-intact', 'ref-intact', 'case-intact');
  permit('g-denied', 'ref-denied', 'case-denied', 5);

  for (const [report, referral, subject, grant] of [
    ['r-lost', 'ref-lost', 'case-lost', 'g-lost'],
    ['r-intact', 'ref-intact', 'case-intact', 'g-intact'],
    ['r-denied', 'ref-denied', 'case-denied', 'g-denied'],
  ]) {
    lab.issue({
      report, referral, subject, expectedVersion: 0,
      content: { kind: 'synthetic-lab-summary', summary: report },
    });
    const prepared = lab.prepare({ grantId: grant, report, version: 1, ttlMs: 7 * DAY });
    const receipt = hospital.receive(lab.offer({ message: prepared.message }).packet);
    assert.equal(receipt.outcome, 'APPLIED');
    lab.acknowledge(receipt.receipt);
  }
  hospital.close();
  snapshot('hospital');
  hospital = open('hospital');

  // 模拟旧备份缺口：仅 r-lost 丢正文，r-intact 与 r-denied 的收件保持在备份中
  hospital.db.run('DELETE FROM received_reports WHERE report=?', 'r-lost');

  // r-lost：现行授权有效 → 完整恢复
  const lost = hospital.recoveryOpen({ peer: 'lab-bk', referral: 'ref-lost', subject: 'case-lost' });
  const lostEvidence = lab.recoveryAnswer(lost.request);
  const lostPlan = hospital.recoveryApplyEvidence(lostEvidence.evidence);
  assert.deepEqual(lostPlan.missing.map((m) => m.report), ['r-lost']);
  const lostClaim = hospital.recoveryClaim({
    requestId: lost.requestId, grantId: 'g-lost',
    items: lostPlan.missing.map((m) => ({ report: m.report, version: m.version })),
  });
  const lostProcessed = lab.recoveryProcess(lostClaim.claim);
  hospital.recoveryClaimResult(lostProcessed.result);
  const lostShipment = lab.recoveryList({ requestId: lost.requestId }).shipments[0];
  const recovered = hospital.recoveryReceive(lab.recoveryOffer({ message: lostShipment.message }).packet);
  assert.equal(recovered.receipt.body.outcome, 'APPLIED');
  lab.recoveryAcknowledge(recovered.receipt);
  assert.equal(hospital.report({ peer: 'lab-bk', report: 'r-lost' }).version, 1);

  // r-intact：证据显示完好，无缺失条目，不产生恢复件
  const intact = hospital.recoveryOpen({ peer: 'lab-bk', referral: 'ref-intact', subject: 'case-intact' });
  const intactPlan = hospital.recoveryApplyEvidence(lab.recoveryAnswer(intact.request).evidence);
  assert.equal(intactPlan.missing.length, 0);
  assert.equal(intactPlan.intact.length, 1);
  assert.equal(hospital.report({ peer: 'lab-bk', report: 'r-intact' }).version, 1);

  // r-denied：备份中本完好，但同样出现灾后缺口；实验室现行授权撤回 → 明确拒绝、保留事实
  hospital.db.run('DELETE FROM received_reports WHERE report=?', 'r-denied');
  const denied2 = hospital.recoveryOpen({ peer: 'lab-bk', referral: 'ref-denied', subject: 'case-denied' });
  const deniedPlan2 = hospital.recoveryApplyEvidence(lab.recoveryAnswer(denied2.request).evidence);
  assert.equal(deniedPlan2.missing.length, 1);
  lab.withdraw({ id: 'g-denied', direction: 'out', reason: '灾后不再授权' });
  const deniedClaim = hospital.recoveryClaim({
    requestId: denied2.requestId, grantId: 'g-denied',
    items: deniedPlan2.missing.map((m) => ({ report: m.report, version: m.version })),
  });
  const deniedProcessed = lab.recoveryProcess(deniedClaim.claim);
  hospital.recoveryClaimResult(deniedProcessed.result);
  assert.equal(deniedProcessed.result.body.items[0].reason, 'GRANT_WITHDRAWN');
  assert.throws(() => hospital.report({ peer: 'lab-bk', report: 'r-denied' }), { code: 'UNKNOWN_REPORT' });

  // 账本关闭重开后恢复凭据仍可查，两端 verify 通过
  hospital.close();
  hospital = open('hospital');
  assert.equal(hospital.verify().recovery.sessions, 3);
  assert.equal(lab.verify().recovery.sessions, 3);
  lab.close();
  hospital.close();
});

function completedRecoveryEnv(t) {
  const env = envWith(t);
  env.connect();
  env.permits();
  env.issueVersions('r-lost', 'ref-lost', 'case-lost', 1);
  env.deliver('r-lost', 1);
  env.hospital.db.run('DELETE FROM received_reports WHERE report=?', 'r-lost');
  const { requestId, plan } = env.evidenceFor('ref-lost', 'case-lost');
  const claim = env.hospital.recoveryClaim({
    requestId, grantId: 'p-recovery',
    items: plan.missing.map((m) => ({ report: m.report, version: m.version })),
  });
  const processed = env.lab.recoveryProcess(claim.claim);
  const message = processed.packets[0].message;
  const received = env.hospital.recoveryReceive(env.lab.recoveryOffer({ message }).packet);
  assert.equal(received.receipt.body.outcome, 'APPLIED');
  assert.equal(env.hospital.verify().recovery.shipments, 1);
  return { env, requestId, message };
}

test('完整性核验发现对恢复送件密封件摘要的篡改，损坏数据保留可查', (t) => {
  const { env, message } = completedRecoveryEnv(t);
  const raw = new DatabaseSync(join(env.directory, 'hospital.sqlite'));
  try {
    raw.prepare('UPDATE recovery_shipments SET packet_hash=? WHERE message=?')
      .run('a'.repeat(64), message);
    assert.throws(() => env.hospital.verify(), { code: 'INTEGRITY' });
    // 篡改后数据仍在，可用于取证
    assert.equal(raw.prepare('SELECT message FROM recovery_shipments WHERE message=?').get(message).message, message);
  } finally {
    raw.close();
  }
});

test('完整性核验发现对恢复条目终局的篡改', (t) => {
  const { env, requestId } = completedRecoveryEnv(t);
  const raw = new DatabaseSync(join(env.directory, 'hospital.sqlite'));
  try {
    raw.prepare("UPDATE recovery_items SET item_state='INTACT' WHERE request_id=?").run(requestId);
    assert.throws(() => env.hospital.verify(), { code: 'INTEGRITY' });
  } finally {
    raw.close();
  }
});

test('完整性核验发现对恢复会话签名凭据的篡改', (t) => {
  const { env, requestId } = completedRecoveryEnv(t);
  const raw = new DatabaseSync(join(env.directory, 'hospital.sqlite'));
  try {
    raw.prepare("UPDATE recovery_sessions SET subject='case-tampered' WHERE request_id=?").run(requestId);
    assert.throws(() => env.hospital.verify(), { code: 'INTEGRITY' });
  } finally {
    raw.close();
  }
});
