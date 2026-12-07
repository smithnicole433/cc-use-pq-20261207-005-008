import { randomUUID } from 'node:crypto';
import {
  checkEnvelope, checkReceipt, closeReceipt, ensure, hash, hex, id, int, openEnvelope,
  recoveryEvidenceLimit, recoveryItemLimit, recoveryProtocols, seal, shape, signDocument,
  verifyDocument,
} from '../exchange/wire.js';
import { event, json, parse } from './database.js';

const requestStates = new Set(['CLAIMED', 'SHIPPED']);
const resultReasons = new Set([
  'UNKNOWN_GRANT', 'RECOVERY_SCOPE', 'GRANT_WITHDRAWN', 'GRANT_WINDOW', 'GRANT_LIMIT',
  'SOURCE_MISSING', 'EVIDENCE_MISMATCH',
]);
const reasons = new Set([
  ...resultReasons,
  'EVIDENCE_DELIVERED', 'NOT_DELIVERED', 'INTACT_REPORT', 'MISSING_REPORT', 'DIGEST_CONFLICT',
  'RECOVERY_SENT', 'REPORT_ACCEPTED', 'SAME_REPORT', 'PREDECESSOR_MISSING', 'REPORT_CHAIN', 'REPORT_CONFLICT',
]);

function boundedItems(items, max) {
  ensure(Array.isArray(items) && items.length > 0 && items.length <= max, 'FORMAT', '对账条目数量超出范围');
}

function validateEvidenceItem(item) {
  shape(item, ['report', 'version', 'delivered', 'outcome', 'deliveredAt'],
    ['originalMessage', 'originalPacketHash', 'reportHash', 'receipt']);
  id(item.report);
  int(item.version, 1);
  ensure(typeof item.delivered === 'boolean', 'FORMAT', '递送事实需为布尔值');
  id(item.outcome);
  ensure(item.deliveredAt === null || Number.isSafeInteger(item.deliveredAt), 'FORMAT', '递送时刻无效');
  if (item.delivered) {
    ensure(['APPLIED', 'ALREADY_CURRENT'].includes(item.outcome) && item.deliveredAt !== null
      && item.originalMessage && hex(item.originalPacketHash) && hex(item.reportHash), 'FORMAT',
      '正式递送证据字段不完整');
    id(item.originalMessage);
    shape(item.receipt, ['protocol', 'body', 'signature']);
  } else {
    ensure(item.outcome !== 'APPLIED' && item.outcome !== 'ALREADY_CURRENT'
      && item.originalMessage === undefined && item.originalPacketHash === undefined
      && item.reportHash === undefined && item.receipt === undefined, 'FORMAT',
      '未正式递送的证据不应携带递送凭据');
  }
  return item;
}

function validateCommonBody(body) {
  id(body.from);
  id(body.to);
  id(body.requestId);
  id(body.referral);
  id(body.subject);
  int(body.time);
}

function validateRequestBody(body) {
  shape(body, ['from', 'to', 'requestId', 'referral', 'subject', 'time']);
  validateCommonBody(body);
  return body;
}

function validateEvidenceBody(body) {
  shape(body, ['from', 'to', 'requestId', 'referral', 'subject', 'time', 'items']);
  validateCommonBody(body);
  boundedItems(body.items, recoveryEvidenceLimit);
  for (const item of body.items) {
    validateEvidenceItem(item);
  }
  return body;
}

function validateClaimItem(item) {
  shape(item, ['report', 'version', 'originalMessage', 'originalPacketHash']);
  id(item.report);
  int(item.version, 1);
  id(item.originalMessage);
  hex(item.originalPacketHash);
  return item;
}

function validateClaimBody(body) {
  shape(body, ['from', 'to', 'requestId', 'grantId', 'purpose', 'referral', 'subject', 'time', 'items']);
  id(body.from);
  id(body.to);
  id(body.requestId);
  id(body.grantId);
  id(body.purpose);
  id(body.referral);
  id(body.subject);
  int(body.time);
  boundedItems(body.items, recoveryItemLimit);
  const seen = new Set();
  for (const item of body.items) {
    validateClaimItem(item);
    const key = item.report + '#' + item.version;
    ensure(!seen.has(key), 'FORMAT', '补领条目重复');
    seen.add(key);
  }
  return body;
}

function validateResultBody(body) {
  shape(body, ['from', 'to', 'requestId', 'time', 'items']);
  id(body.from);
  id(body.to);
  id(body.requestId);
  int(body.time);
  boundedItems(body.items, recoveryItemLimit);
  for (const item of body.items) {
    shape(item, ['report', 'version', 'shipped', 'reason'], ['message', 'packetHash']);
    id(item.report);
    int(item.version, 1);
    ensure(typeof item.shipped === 'boolean', 'FORMAT', '补送结果需为布尔值');
    id(item.reason);
    ensure(reasons.has(item.reason), 'FORMAT', '补送结果原因无效');
    if (item.shipped) {
      ensure(item.reason === 'RECOVERY_SENT' && item.message && hex(item.packetHash), 'FORMAT', '补送成功条目字段不完整');
      id(item.message);
    } else {
      ensure(item.message === undefined && item.packetHash === undefined, 'FORMAT', '未补送条目不应携带送件凭据');
    }
  }
  return body;
}

function itemView(row) {
  return {
    requestId: row.request_id,
    report: row.report,
    version: row.version,
    state: row.item_state,
    reason: row.reason,
    reportHash: row.report_hash,
    originalMessage: row.original_message,
    originalPacketHash: row.original_packet_hash,
    originalOutcome: row.original_outcome,
    deliveredAt: row.delivered_at,
    sourceMessage: row.source_message,
  };
}

function shipmentView(row) {
  return {
    message: row.message,
    requestId: row.request_id,
    peer: row.peer,
    grantId: row.grant_id,
    report: row.report,
    version: row.version,
    state: row.state,
    packetHash: row.packet_hash,
    expires: row.expires,
    offerCount: row.offer_count,
    offeredAt: row.offered_at,
    receiptAt: row.receipt_at,
    stopReason: row.stop_reason,
    originalMessage: row.original_message,
    originalPacketHash: row.original_packet_hash,
  };
}

export class RecoveryCoordinator {
  constructor(db, identity, authority, reports) {
    this.db = db;
    this.identity = identity;
    this.authority = authority;
    this.reports = reports;
  }

  session(requestId, direction = null) {
    const row = this.db.one('SELECT * FROM recovery_sessions WHERE request_id=?', id(requestId));
    ensure(row, 'UNKNOWN_RECOVERY', '灾后对账会话不存在');
    ensure(direction === null || row.direction === direction, 'RECOVERY_SCOPE', '对账会话方向与操作不符');
    return row;
  }

  item(requestId, report, version) {
    return this.db.one('SELECT * FROM recovery_items WHERE request_id=? AND report=? AND version=?',
      id(requestId), id(report), int(version, 1));
  }

  // ---- 接收医院：发起仅限本转诊的对账请求 ----
  openEvidence(input, now) {
    shape(input, ['peer', 'referral', 'subject']);
    const peer = this.authority.peer(input.peer);
    const referral = id(input.referral);
    const subject = id(input.subject);
    const requestId = randomUUID();
    const body = {
      from: this.identity.institution,
      to: peer.institution,
      requestId,
      referral,
      subject,
      time: now,
    };
    const request = signDocument(recoveryProtocols.request, body, this.identity);
    this.db.run(`INSERT INTO recovery_sessions(request_id,direction,peer,referral,subject,request,created,updated)
      VALUES (?,?,?,?,?,?,?,?)`, requestId, 'out', peer.institution, referral, subject, json(request), now, now);
    return event(requestId, { requestId, peer: peer.institution, referral, subject, request });
  }

  // ---- 实验室：核验对账请求并只返回该转诊范围内可证明的旧递送事实 ----
  answerEvidence(document, now) {
    shape(document, ['protocol', 'body', 'signature']);
    ensure(document.body?.to === this.identity.institution, 'ROUTE', '对账请求不是寄给本机构');
    const peer = this.authority.peer(document.body.from);
    const body = verifyDocument(document, recoveryProtocols.request, peer);
    validateRequestBody(body);
    ensure(body.to === this.identity.institution, 'ROUTE', '对账请求不是寄给本机构');
    const existing = this.db.one('SELECT request_id FROM recovery_sessions WHERE request_id=?', body.requestId);
    ensure(!existing, 'RECOVERY_SCOPE', '对账请求编号已使用');
    ensure(Math.abs(body.time - now) <= 300_000, 'RECOVERY_TIME', '对账请求时间超出可接受时差');
    const rows = this.db.all(`SELECT o.*, r.referral AS bound_referral, r.subject AS bound_subject,
      r.content_hash AS report_hash
      FROM outgoing o JOIN reports r ON r.report=o.report AND r.version=o.version
      WHERE o.peer=? AND r.referral=? ORDER BY o.report,o.version`, peer.institution, body.referral);
    const items = rows.map((row) => {
      ensure(row.bound_referral === body.referral && row.bound_subject === body.subject, 'RECOVERY_SCOPE',
        '旧递送的病例范围与对账请求不符');
      const delivered = row.state === 'DELIVERED'
        && ['APPLIED', 'ALREADY_CURRENT'].includes(parse(row.receipt).body.outcome);
      if (!delivered) {
        return {
          report: row.report, version: row.version, delivered: false, outcome: row.state, deliveredAt: null,
        };
      }
      const receipt = parse(row.receipt);
      return {
        report: row.report,
        version: row.version,
        delivered: true,
        outcome: receipt.body.outcome,
        deliveredAt: receipt.body.time,
        originalMessage: row.message,
        originalPacketHash: row.packet_hash,
        reportHash: row.report_hash,
        receipt,
      };
    });
    const answer = {
      from: this.identity.institution,
      to: peer.institution,
      requestId: body.requestId,
      referral: body.referral,
      subject: body.subject,
      time: now,
      items,
    };
    const evidence = signDocument(recoveryProtocols.evidence, answer, this.identity);
    this.db.run(`INSERT INTO recovery_sessions(request_id,direction,peer,referral,subject,request,evidence,
      created,updated) VALUES (?,?,?,?,?,?,?,?,?)`,
    body.requestId, 'in', peer.institution, body.referral, body.subject, json(document), json(evidence), now, now);
    return event(body.requestId, { requestId: body.requestId, evidence });
  }

  // ---- 接收医院：核对证据并在本地区分缺失、完好与摘要冲突 ----
  applyEvidence(document, now) {
    shape(document, ['protocol', 'body', 'signature']);
    ensure(document.body?.to === this.identity.institution, 'ROUTE', '证据不是寄给本机构');
    const session = this.session(document.body.requestId, 'out');
    const peer = this.authority.peer(session.peer);
    const body = verifyDocument(document, recoveryProtocols.evidence, peer);
    validateEvidenceBody(body);
    ensure(body.to === this.identity.institution && body.from === session.peer
      && body.referral === session.referral && body.subject === session.subject, 'ROUTE', '证据范围与对账请求不符');
    const plan = [];
    for (const item of body.items) {
      let state;
      let reason;
      let reportHash = null;
      const local = this.db.one('SELECT * FROM received_reports WHERE peer=? AND report=? AND version=?',
        session.peer, item.report, item.version);
      if (!item.delivered) {
        state = 'REJECTED';
        reason = 'NOT_DELIVERED';
      } else if (local) {
        if (local.content_hash !== item.reportHash) {
          state = 'CONFLICT';
          reason = 'DIGEST_CONFLICT';
          reportHash = item.reportHash;
        } else {
          state = 'INTACT';
          reason = 'INTACT_REPORT';
          reportHash = local.content_hash;
        }
      } else {
        state = 'MISSING';
        reason = 'MISSING_REPORT';
        reportHash = item.reportHash;
      }
      const existing = this.item(session.request_id, item.report, item.version);
      ensure(!existing || existing.item_state === state, 'RECOVERY_SCOPE', '同一证据条目给出了冲突结论');
      this.db.run(`INSERT INTO recovery_items(request_id,report,version,item_state,reason,report_hash,
        original_message,original_packet_hash,original_outcome,delivered_at,evidence)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(request_id,report,version) DO UPDATE SET item_state=excluded.item_state,
        reason=excluded.reason,report_hash=excluded.report_hash,evidence=excluded.evidence`,
      session.request_id, item.report, item.version, state, reason, reportHash,
      item.delivered ? item.originalMessage : null,
      item.delivered ? item.originalPacketHash : null,
      item.delivered ? item.outcome : null,
      item.delivered ? item.deliveredAt : null, json(item));
      plan.push(itemView(this.item(session.request_id, item.report, item.version)));
    }
    this.db.run('UPDATE recovery_sessions SET evidence=?,updated=? WHERE request_id=?',
      json(document), now, session.request_id);
    return event(session.request_id, {
      requestId: session.request_id,
      missing: plan.filter((entry) => entry.state === 'MISSING'),
      intact: plan.filter((entry) => entry.state === 'INTACT'),
      conflicts: plan.filter((entry) => entry.state === 'CONFLICT'),
      notDelivered: plan.filter((entry) => entry.state === 'REJECTED'),
    });
  }

  // ---- 接收医院：只对确有缺失且现行接收许可覆盖的条目发起补领 ----
  openClaim(input, now) {
    shape(input, ['requestId', 'grantId', 'items']);
    const session = this.session(input.requestId, 'out');
    ensure(session.claim === null, 'RECOVERY_SCOPE', '该对账会话已经提出补领');
    const grant = this.authority.requireGrant(input.grantId, 'in');
    const violation = this.authority.activeGrant(grant, {
      peer: session.peer, referral: session.referral, subject: session.subject, purpose: grant.purpose,
    }, now);
    ensure(!violation, violation, '现行接收许可不覆盖本次灾后恢复');
    boundedItems(input.items, recoveryItemLimit);
    const chosen = [];
    for (const candidate of input.items) {
      shape(candidate, ['report', 'version']);
      const row = this.item(session.request_id, candidate.report, int(candidate.version, 1));
      ensure(row && row.item_state === 'MISSING', 'RECOVERY_SCOPE', '只能补领经证据确认且本地缺失的报告');
      const local = this.db.one('SELECT 1 FROM received_reports WHERE peer=? AND report=? AND version=?',
        session.peer, candidate.report, candidate.version);
      ensure(!local, 'RECOVERY_SCOPE', '完好的报告不得再次办理为临床收件');
      chosen.push({
        report: row.report,
        version: row.version,
        originalMessage: row.original_message,
        originalPacketHash: row.original_packet_hash,
      });
    }
    const distinct = new Set(chosen.map((entry) => entry.report + '#' + entry.version));
    ensure(distinct.size === chosen.length, 'FORMAT', '补领条目重复');
    const available = grant.allowance - grant.used;
    ensure(chosen.length <= available, 'GRANT_LIMIT', '恢复条目数量超出接收许可剩余额度');
    const body = {
      from: this.identity.institution,
      to: session.peer,
      requestId: session.request_id,
      grantId: grant.id,
      purpose: grant.purpose,
      referral: session.referral,
      subject: session.subject,
      time: now,
      items: chosen,
    };
    const claim = signDocument(recoveryProtocols.claim, body, this.identity);
    for (const entry of chosen) {
      this.db.run(`UPDATE recovery_items SET item_state='CLAIMED',reason='MISSING_REPORT'
        WHERE request_id=? AND report=? AND version=?`, session.request_id, entry.report, entry.version);
    }
    this.db.run(`UPDATE recovery_sessions SET grant_id=?,purpose=?,claim=?,updated=? WHERE request_id=?`,
      grant.id, grant.purpose, json(claim), now, session.request_id);
    return event(session.request_id, { requestId: session.request_id, grantId: grant.id, claim });
  }

  // ---- 实验室：核查旧回执、请求范围与现行发送授权，逐条办理恢复寄送 ----
  processClaim(document, now) {
    shape(document, ['protocol', 'body', 'signature']);
    ensure(document.body?.to === this.identity.institution, 'ROUTE', '补领声明不是寄给本机构');
    const claimPeer = this.authority.peer(document.body.from);
    const body = verifyDocument(document, recoveryProtocols.claim, claimPeer);
    validateClaimBody(body);
    ensure(body.to === this.identity.institution, 'ROUTE', '补领声明不是寄给本机构');
    const session = this.session(body.requestId, 'in');
    ensure(session.peer === body.from && session.referral === body.referral
      && session.subject === body.subject, 'RECOVERY_SCOPE', '补领范围与对账会话不符');
    const evidence = parse(session.evidence).body;
    const evidenceMap = new Map(evidence.items.filter((item) => item.delivered)
      .map((item) => [item.report + '#' + item.version, item]));
    const grant = this.authority.grant(body.grantId, 'out');
    const scope = {
      peer: session.peer, referral: session.referral, subject: session.subject, purpose: body.purpose,
    };
    const results = [];
    const packets = [];
    const recordRejection = (requested, reason, proven) => {
      results.push({ report: requested.report, version: requested.version, shipped: false, reason });
      this.db.run(`INSERT INTO recovery_items(request_id,report,version,item_state,reason,report_hash,
        original_message,original_packet_hash,original_outcome,delivered_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(request_id,report,version) DO UPDATE SET item_state='REJECTED',reason=excluded.reason`,
      session.request_id, requested.report, requested.version, 'REJECTED', reason,
      proven?.reportHash ?? null, proven?.originalMessage ?? null, proven?.originalPacketHash ?? null,
      proven?.outcome ?? null, proven?.deliveredAt ?? null);
    };
    for (const requested of body.items) {
      const key = requested.report + '#' + requested.version;
      const proven = evidenceMap.get(key);
      if (!proven
        || proven.originalMessage !== requested.originalMessage
        || proven.originalPacketHash !== requested.originalPacketHash) {
        recordRejection(requested, 'EVIDENCE_MISMATCH', proven);
        continue;
      }
      const original = this.db.one('SELECT * FROM outgoing WHERE message=?', proven.originalMessage);
      if (!original || original.packet_hash !== proven.originalPacketHash || original.state !== 'DELIVERED') {
        recordRejection(requested, 'SOURCE_MISSING', proven);
        continue;
      }
      if (!grant) {
        recordRejection(requested, 'UNKNOWN_GRANT', proven);
        continue;
      }
      const violation = this.authority.activeGrant(grant, scope, now, { consume: true });
      if (violation) {
        recordRejection(requested, violation, proven);
        continue;
      }
      let report;
      try {
        report = this.reports.source(requested.report, requested.version);
      } catch {
        recordRejection(requested, 'SOURCE_MISSING', proven);
        continue;
      }
      if (report.referral !== session.referral || report.subject !== session.subject) {
        recordRejection(requested, 'RECOVERY_SCOPE', proven);
        continue;
      }
      const peer = this.authority.peer(session.peer);
      const message = randomUUID();
      const expires = Math.min(now + 7 * 24 * 60 * 60 * 1000, grant.ends);
      const packet = seal({
        message, expires, now,
        payload: {
          grantId: grant.id,
          purpose: grant.purpose,
          report,
          recovery: {
            requestId: session.request_id,
            originalMessage: proven.originalMessage,
            originalPacketHash: proven.originalPacketHash,
            originalReceipt: proven.receipt,
          },
        },
        from: this.identity,
        to: peer,
      });
      this.authority.consume(grant);
      const digest = hash(packet);
      this.db.run(`INSERT INTO recovery_shipments(message,request_id,peer,direction,grant_id,report,version,
        packet,packet_hash,created,expires,state,original_message,original_packet_hash)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,'READY',?,?)`,
      message, session.request_id, peer.institution, 'out', grant.id, report.report, report.version,
      json(packet), digest, now, expires, proven.originalMessage, proven.originalPacketHash);
      this.db.run(`INSERT INTO recovery_items(request_id,report,version,item_state,reason,report_hash,
        original_message,original_packet_hash,original_outcome,delivered_at,source_message)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      session.request_id, report.report, report.version, 'SHIPPED', 'RECOVERY_SENT', hash(report),
      proven.originalMessage, proven.originalPacketHash, proven.outcome, proven.deliveredAt, message);
      results.push({
        report: report.report, version: report.version, shipped: true,
        reason: 'RECOVERY_SENT', message, packetHash: digest,
      });
      packets.push({ message, packet });
    }
    const answer = {
      from: this.identity.institution,
      to: session.peer,
      requestId: session.request_id,
      time: now,
      items: results,
    };
    const result = signDocument(recoveryProtocols.result, answer, this.identity);
    this.db.run('UPDATE recovery_sessions SET grant_id=?,purpose=?,claim=?,result=?,updated=? WHERE request_id=?',
      grant?.id ?? body.grantId, body.purpose, json(document), json(result), now, session.request_id);
    return event(session.request_id, { requestId: session.request_id, result, packets });
  }

  // ---- 实验室：取出恢复寄送密文（不生成新密文） ----
  offerRecovery(input, now) {
    shape(input, ['message']);
    const row = this.db.one('SELECT * FROM recovery_shipments WHERE message=? AND direction=?',
      id(input.message), 'out');
    ensure(row, 'UNKNOWN_MESSAGE', '找不到恢复送件');
    if (!['READY', 'OFFERED', 'DEFERRED'].includes(row.state)) {
      return event(row.message, shipmentView(row));
    }
    const peer = this.authority.peerRow(row.peer);
    let stopped = null;
    if (peer.disabled !== null) {
      stopped = 'PEER_DISABLED';
    } else if (now >= row.expires) {
      stopped = 'EXPIRED';
    } else {
      const grant = this.authority.grant(row.grant_id, 'out');
      if (grant?.withdrawn !== null) {
        stopped = 'GRANT_WITHDRAWN';
      }
    }
    if (stopped) {
      this.db.run('UPDATE recovery_shipments SET state=?,stop_reason=? WHERE message=?',
        'STOPPED', stopped, row.message);
      return event(row.message, shipmentView(this.db.one('SELECT * FROM recovery_shipments WHERE message=?', row.message)));
    }
    const packet = parse(row.packet);
    ensure(hash(packet) === row.packet_hash, 'INTEGRITY', '恢复密封件摘要不一致');
    this.db.run('UPDATE recovery_shipments SET state=?,offer_count=offer_count+1,offered_at=? WHERE message=?',
      'OFFERED', now, row.message);
    return event(row.message, {
      ...shipmentView(this.db.one('SELECT * FROM recovery_shipments WHERE message=?', row.message)), packet,
    });
  }

  // ---- 接收医院：办理恢复寄送，沿用同一修订链与许可判断 ----
  receiveRecovery(packet, now) {
    ensure(packet?.header?.to === this.identity.institution, 'ROUTE', '恢复密封件不是寄给本机构');
    const peer = this.authority.peer(packet.header.from, false);
    const header = checkEnvelope(packet, peer, this.identity.institution);
    const digest = hash(packet);
    const payload = openEnvelope(packet, this.identity, peer);
    shape(payload, ['grantId', 'purpose', 'report', 'recovery']);
    const recovery = payload.recovery;
    shape(recovery, ['requestId', 'originalMessage', 'originalPacketHash', 'originalReceipt']);
    id(recovery.requestId);
    id(recovery.originalMessage);
    hex(recovery.originalPacketHash);
    const session = this.session(recovery.requestId, 'out');
    ensure(session.peer === header.from && session.claim !== null, 'RECOVERY_SCOPE',
      '恢复件不属于本机构已登记的补领会话');
    // 同一恢复送件的重放优先返回原凭据，即使条目已办结也不报错。
    const existingShipment = this.db.one('SELECT * FROM recovery_shipments WHERE message=?', header.message);
    if (existingShipment) {
      ensure(existingShipment.packet_hash === digest, 'MESSAGE_CONFLICT', '同一恢复送件标识的密文不同');
      if (existingShipment.state !== 'DEFERRED') {
        return event(header.message, {
          ...shipmentView(existingShipment), receipt: parse(existingShipment.receipt),
        });
      }
    }
    const item = this.item(recovery.requestId, payload.report.report, payload.report.version);
    // 范围外或已完好条目不抛错，而以明确终局回执拒绝，且绝不写入临床收件。
    let decision = null;
    if (!item || !requestStates.has(item.item_state)) {
      decision = { outcome: 'REJECTED', reason: 'RECOVERY_SCOPE' };
    } else if (item.original_message !== recovery.originalMessage
      || item.original_packet_hash !== recovery.originalPacketHash) {
      decision = { outcome: 'REJECTED', reason: 'EVIDENCE_MISMATCH' };
    } else {
      const originalReceipt = checkReceipt(recovery.originalReceipt, this.identity, peer);
      if (originalReceipt.from !== this.identity.institution || originalReceipt.to !== peer.institution
        || originalReceipt.message !== recovery.originalMessage
        || originalReceipt.packetHash !== recovery.originalPacketHash
        || !['APPLIED', 'ALREADY_CURRENT'].includes(originalReceipt.outcome)) {
        decision = { outcome: 'REJECTED', reason: 'EVIDENCE_MISMATCH' };
      }
    }
    if (header.expires <= now) {
      decision = { outcome: 'REJECTED', reason: 'EXPIRED' };
    }
    if (this.authority.peerRow(header.from).disabled !== null) {
      decision = { outcome: 'REJECTED', reason: 'PEER_DISABLED' };
    }
    const grant = this.authority.grant(payload.grantId, 'in');
    const violation = this.authority.activeGrant(grant, {
      peer: header.from,
      referral: payload.report.referral,
      subject: payload.report.subject,
      purpose: payload.purpose,
    }, now);
    if (!decision) {
      const already = this.db.one('SELECT 1 FROM received_reports WHERE peer=? AND report=? AND version=?',
        header.from, payload.report.report, payload.report.version);
      if (already) {
        decision = { outcome: 'REJECTED', reason: 'RECOVERY_SCOPE' };
      } else if (violation) {
        decision = { outcome: 'REJECTED', reason: violation };
      } else {
        decision = this.reports.decide(payload.report, header.from, header.message, grant.id, now);
        if (decision.outcome === 'APPLIED') {
          this.authority.consume(grant);
        }
      }
    }
    const receipt = this.recoveryReceipt(packet, decision, now);
    const state = decision.outcome === 'DEFERRED' ? 'DEFERRED'
      : decision.outcome === 'REJECTED' ? 'REJECTED' : 'DELIVERED';
    if (existingShipment) {
      this.db.run(`UPDATE recovery_shipments SET state=?,receipt=?,receipt_at=? WHERE message=?`,
        state, json(receipt), now, header.message);
    } else {
      this.db.run(`INSERT INTO recovery_shipments(message,request_id,peer,direction,grant_id,report,version,
        packet,packet_hash,created,expires,state,receipt,receipt_at,original_message,original_packet_hash)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      header.message, recovery.requestId, header.from, 'in', grant?.id ?? payload.grantId, payload.report.report,
      payload.report.version, json(packet), digest, header.issued, header.expires, state,
      json(receipt), now, recovery.originalMessage, recovery.originalPacketHash);
    }
    if (item) {
      if (decision.outcome !== 'DEFERRED') {
        this.db.run('UPDATE recovery_items SET item_state=?,reason=?,source_message=? WHERE request_id=? AND report=? AND version=?',
          decision.outcome, decision.reason, header.message,
          recovery.requestId, payload.report.report, payload.report.version);
      } else {
        this.db.run('UPDATE recovery_items SET reason=? WHERE request_id=? AND report=? AND version=?',
          decision.reason, recovery.requestId, payload.report.report, payload.report.version);
      }
    }
    return event(header.message, { ...shipmentView(
      this.db.one('SELECT * FROM recovery_shipments WHERE message=?', header.message)), receipt });
  }

  recoveryReceipt(packet, decision, now) {
    return closeReceipt(packet, decision, this.identity, now);
  }

  // ---- 接收医院：重审暂存的恢复件 ----
  retryRecovery(input, now) {
    shape(input, ['message']);
    const row = this.db.one('SELECT * FROM recovery_shipments WHERE message=? AND direction=?',
      id(input.message), 'in');
    ensure(row, 'UNKNOWN_MESSAGE', '恢复收件不存在');
    ensure(row.state === 'DEFERRED', 'RECOVERY_SCOPE', '该恢复件不在待重审状态');
    return this.receiveRecovery(parse(row.packet), now);
  }

  // ---- 接收医院：登记实验室补领处理结果（终局拒绝也保留原事实） ----
  applyClaimResult(document, now) {
    shape(document, ['protocol', 'body', 'signature']);
    ensure(document.body?.to === this.identity.institution, 'ROUTE', '补领处理结果不是寄给本机构');
    const resultPeer = this.authority.peer(document.body.from);
    const body = verifyDocument(document, recoveryProtocols.result, resultPeer);
    validateResultBody(body);
    const session = this.session(body.requestId, 'out');
    ensure(body.to === this.identity.institution && body.from === session.peer, 'ROUTE',
      '补领处理结果机构绑定不符');
    const known = new Set(this.db.all('SELECT report,version FROM recovery_items WHERE request_id=?',
      session.request_id).map((row) => row.report + '#' + row.version));
    for (const entry of body.items) {
      const key = entry.report + '#' + entry.version;
      ensure(known.has(key), 'RECOVERY_SCOPE', '只能回写本对账会话内的补领条目');
      if (!entry.shipped) {
        ensure(resultReasons.has(entry.reason), 'FORMAT', '拒绝原因无效');
        this.db.run('UPDATE recovery_items SET item_state=?,reason=? WHERE request_id=? AND report=? AND version=?',
          'REJECTED', entry.reason, session.request_id, entry.report, entry.version);
      }
    }
    this.db.run('UPDATE recovery_sessions SET result=?,updated=? WHERE request_id=?',
      json(document), now, session.request_id);
    return event(session.request_id, { requestId: session.request_id, items: body.items });
  }

  // ---- 实验室：核验恢复寄送回执并区分原递送、恢复寄送与存续 ----
  acknowledgeRecovery(receipt, now) {
    shape(receipt, ['protocol', 'body', 'signature']);
    shape(receipt.body, ['from', 'to', 'message', 'packetHash', 'outcome', 'reason', 'time']);
    const row = this.db.one('SELECT * FROM recovery_shipments WHERE message=? AND direction=?',
      receipt.body.message, 'out');
    ensure(row, 'UNKNOWN_MESSAGE', '找不到恢复送件');
    const peer = this.authority.peer(row.peer, false);
    const body = checkReceipt(receipt, peer, this.identity);
    ensure(body.packetHash === row.packet_hash && row.offer_count > 0, 'RECEIPT_MISMATCH',
      '恢复回执未对应已实际取出的同一密封件');
    ensure(body.time >= row.created - 300_000 && body.time <= now + 300_000, 'RECEIPT_TIME',
      '恢复回执时间超出可接受时差');
    const representation = json(receipt);
    if (row.receipt === representation) {
      return event(row.message, shipmentView(row));
    }
    if (row.receipt !== null) {
      const previous = parse(row.receipt).body;
      if (previous.outcome !== 'DEFERRED' && body.outcome === 'DEFERRED') {
        return event(row.message, shipmentView(row));
      }
      ensure(previous.outcome === 'DEFERRED', 'RECEIPT_CONFLICT', '恢复送件终局回执不可改写');
    }
    const state = body.outcome === 'DEFERRED'
      ? (row.state === 'STOPPED' ? row.state : 'DEFERRED')
      : body.outcome === 'REJECTED' ? 'REJECTED' : 'DELIVERED';
    this.db.run('UPDATE recovery_shipments SET state=?,receipt=?,receipt_at=? WHERE message=?',
      state, representation, now, row.message);
    if (body.outcome !== 'DEFERRED') {
      this.db.run('UPDATE recovery_items SET item_state=?,reason=? WHERE request_id=? AND report=? AND version=?',
        body.outcome, body.reason, row.request_id, row.report, row.version);
    }
    return event(row.message, shipmentView(this.db.one('SELECT * FROM recovery_shipments WHERE message=?', row.message)));
  }

  // ---- 查询：补领条目、恢复送件与详情（含原件、原签回执、本次凭据） ----
  listRecovery(query = {}) {
    shape(query, [], ['requestId', 'peer', 'state']);
    const requestId = query.requestId === undefined ? null : id(query.requestId);
    const peer = query.peer === undefined ? null : id(query.peer);
    const state = query.state ?? null;
    if (state !== null) {
      ensure(['READY', 'OFFERED', 'STOPPED', 'DELIVERED', 'REJECTED', 'DEFERRED'].includes(state),
        'FORMAT', '未知恢复送件状态');
    }
    const shipments = this.db.all(`SELECT * FROM recovery_shipments
      WHERE (? IS NULL OR request_id=?) AND (? IS NULL OR peer=?) AND (? IS NULL OR state=?)
      ORDER BY created,message`, requestId, requestId, peer, peer, state, state).map(shipmentView);
    const sessions = this.db.all('SELECT request_id AS requestId,direction,peer,referral,subject,grant_id AS grantId,'
      + 'created,updated FROM recovery_sessions ORDER BY created,request_id').map((row) => ({ ...row }));
    return { sessions, shipments };
  }

  recoveryItems(input) {
    shape(input, ['requestId']);
    const session = this.session(input.requestId);
    const rows = this.db.all('SELECT * FROM recovery_items WHERE request_id=? ORDER BY report,version',
      session.request_id);
    return { requestId: session.request_id, items: rows.map(itemView) };
  }

  recoveryDetail(input) {
    shape(input, ['message']);
    const row = this.db.one('SELECT * FROM recovery_shipments WHERE message=?', id(input.message));
    ensure(row, 'UNKNOWN_MESSAGE', '恢复送件不存在');
    const session = this.session(row.request_id);
    const evidenceRow = this.item(row.request_id, row.report, row.version);
    let originalReceipt = evidenceRow?.evidence ? parse(evidenceRow.evidence).receipt ?? null : null;
    if (!originalReceipt && session.evidence !== null) {
      const match = parse(session.evidence).body.items
        .find((entry) => entry.report === row.report && entry.version === row.version);
      originalReceipt = match?.receipt ?? null;
    }
    return {
      ...shipmentView(row),
      direction: row.direction,
      receipt: row.receipt ? parse(row.receipt) : null,
      provenance: {
        requestId: row.request_id,
        referral: session.referral,
        subject: session.subject,
        originalMessage: row.original_message,
        originalPacketHash: row.original_packet_hash,
        originalReceipt,
      },
    };
  }

  // ---- 到期清理：恢复送件独立于正常送件 ----
  expire(peer, now, limit) {
    const rows = this.db.all(`SELECT message FROM recovery_shipments WHERE state IN ('READY','OFFERED','DEFERRED')
      AND expires<=? AND (? IS NULL OR peer=?) ORDER BY expires,message LIMIT ?`, now, peer, peer, limit);
    for (const { message } of rows) {
      this.db.run("UPDATE recovery_shipments SET state='STOPPED',stop_reason='EXPIRED' WHERE message=?", message);
    }
    return rows.map(({ message }) => message);
  }
}
